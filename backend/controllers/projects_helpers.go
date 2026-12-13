package controllers

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/diggerhq/digger/backend/models"
	"github.com/diggerhq/digger/backend/utils"
	"github.com/diggerhq/digger/libs/ci/github"
	"github.com/diggerhq/digger/libs/digger_config"
	orchestrator_scheduler "github.com/diggerhq/digger/libs/scheduler"
	"github.com/diggerhq/digger/libs/spec"
)

func IsDriftStatusJob(job *models.DiggerJob) (bool, error) {
	if job == nil || job.Batch == nil {
		return false, nil
	}

	if job.Batch.BatchType != orchestrator_scheduler.DiggerCommandPlan || job.Batch.PrNumber != 0 {
		return false, nil
	}

	var vcsSpec spec.VcsSpec
	err := json.Unmarshal(job.SerializedVcsSpec, &vcsSpec)
	if err != nil {
		return false, err
	}

	return strings.EqualFold(vcsSpec.VcsType, "noop"), nil
}

func ProjectDriftStateMachineApply(project models.Project, tfplan string, resourcesCreated uint, resourcesUpdated uint, resourcesDeleted uint) error {
	isEmptyPlan := resourcesCreated == 0 && resourcesUpdated == 0 && resourcesDeleted == 0
	wasEmptyPlan := project.DriftToCreate == 0 && project.DriftToUpdate == 0 && project.DriftToDelete == 0
	if isEmptyPlan {
		project.DriftStatus = models.DriftStatusNoDrift
	}
	if !isEmptyPlan && wasEmptyPlan {
		project.DriftStatus = models.DriftStatusNewDrift
	}
	if !isEmptyPlan && !wasEmptyPlan {
		if project.DriftTerraformPlan != tfplan {
			if project.DriftStatus == models.DriftStatusAcknowledgeDrift {
				project.DriftStatus = models.DriftStatusNewDrift
			}
		}
	}

	project.DriftTerraformPlan = tfplan
	project.DriftToCreate = resourcesCreated
	project.DriftToUpdate = resourcesUpdated
	project.DriftToDelete = resourcesDeleted
	project.LatestDriftCheck = time.Now()
	result := models.DB.GormDB.Save(&project)
	if result.Error != nil {
		return result.Error
	}

	return nil
}

// ProjectDriftCheckFailed records that a drift check could not complete (e.g. the plan
// errored) so a failed check is distinguishable from "no drift". Stamps LatestDriftCheck so
// the failure isn't treated as stale, and clears the last-known drift counts so the NEXT
// successful check re-derives drift from a clean baseline (wasEmptyPlan==true) and can
// transition out of check_failed — otherwise a still-drifting project would stay stuck here.
func ProjectDriftCheckFailed(project models.Project, errorOutput string) error {
	project.DriftStatus = models.DriftStatusCheckFailed
	project.DriftTerraformPlan = errorOutput
	project.DriftToCreate = 0
	project.DriftToUpdate = 0
	project.DriftToDelete = 0
	project.LatestDriftCheck = time.Now()
	result := models.DB.GormDB.Save(&project)
	if result.Error != nil {
		return result.Error
	}
	return nil
}

func GenerateChecksSummaryForBatch(batch *models.DiggerBatch) (string, error) {
	summaryEndpoint := os.Getenv("DIGGER_AI_SUMMARY_ENDPOINT")
	if summaryEndpoint == "" {
		slog.Error("DIGGER_AI_SUMMARY_ENDPOINT not set")
		return "", fmt.Errorf("could not generate AI summary, ai summary endpoint missing")
	}
	apiToken := os.Getenv("DIGGER_AI_SUMMARY_API_TOKEN")

	jobs, err := models.DB.GetDiggerJobsForBatch(batch.ID)
	if err != nil {
		slog.Error("Could not get jobs for batch",
			"batchId", batch.ID,
			"error", err,
		)

		return "", fmt.Errorf("could not get jobs for batch: %v", err)
	}

	terraformOutputs := ""
	for _, job := range jobs {
		var jobSpec orchestrator_scheduler.JobJson
		err := json.Unmarshal(job.SerializedJobSpec, &jobSpec)
		if err != nil {
			slog.Error("Could not unmarshal job spec",
				"jobId", job.DiggerJobID,
				"error", err,
			)

			return "", fmt.Errorf("could not summarize plans due to unmarshalling error: %v", err)
		}

		projectName := jobSpec.ProjectName
		slog.Debug("Adding Terraform output for project",
			"projectName", projectName,
			"jobId", job.DiggerJobID,
			"outputLength", len(job.TerraformOutput),
		)

		terraformOutputs += fmt.Sprintf("<PLAN_START>terraform output for %v: %v <PLAN_END>\n\n", projectName, job.TerraformOutput)
	}

	aiSummary, err := utils.GetAiSummaryFromTerraformPlans(terraformOutputs, summaryEndpoint, apiToken)
	if err != nil {
		slog.Error("Could not generate AI summary from Terraform outputs",
			"batchId", batch.ID,
			"error", err,
		)

		return "", fmt.Errorf("could not summarize terraform outputs: %v", err)
	}

	summary := ""
	if aiSummary != "FOUR_OH_FOUR" {
		summary = fmt.Sprintf(":sparkles: **AI summary (experimental):** %v", aiSummary)
	}

	return summary, nil
}

func GenerateChecksSummaryForJob(job *models.DiggerJob) (string, error) {
	batch := job.Batch
	summaryEndpoint := os.Getenv("DIGGER_AI_SUMMARY_ENDPOINT")
	if summaryEndpoint == "" {
		slog.Info("AI summary endpoint not configured, skipping", "batch", batch.ID, "jobId", job.ID, "DiggerJobId", job.DiggerJobID)
		return "", nil
	}
	apiToken := os.Getenv("DIGGER_AI_SUMMARY_API_TOKEN")

	if job.TerraformOutput == "" {
		slog.Warn("Terraform output not set yet, ignoring this call")
		return "", nil
	}
	terraformOutput := fmt.Sprintf("<PLAN_START>Terraform output for: %v<PLAN_END>\n\n", job.TerraformOutput)
	aiSummary, err := utils.GetAiSummaryFromTerraformPlans(terraformOutput, summaryEndpoint, apiToken)
	if err != nil {
		slog.Error("Could not generate AI summary from Terraform outputs",
			"batchId", batch.ID,
			"error", err,
		)

		return "", fmt.Errorf("could not summarize terraform outputs: %v", err)
	}

	summary := ""

	if job.WorkflowRunUrl != nil {
		summary += fmt.Sprintf(":link: <a href='%v'>CI job</a>\n\n", *job.WorkflowRunUrl)
	}

	if aiSummary != "FOUR_OH_FOUR" {
		summary += fmt.Sprintf(":sparkles: **AI summary (experimental):** %v", aiSummary)
	}

	return summary, nil
}

func UpdateCheckRunForBatch(gh utils.GithubClientProvider, batch *models.DiggerBatch, aiSummaryEnabled bool) error {
	slog.Info("Updating PR status for batch",
		"batchId", batch.ID,
		"prNumber", batch.PrNumber,
		"batchStatus", batch.Status,
		"batchType", batch.BatchType,
	)

	if batch.CheckRunId == nil {
		slog.Warn("Check Run update skipped - CheckRunId is nil",
			"batchId", batch.ID,
			"prNumber", batch.PrNumber,
			"batchStatus", batch.Status,
			"reason", "checkRunId_nil")
		return fmt.Errorf("error checking run id, found nil batch")
	}

	if batch.VCS != models.DiggerVCSGithub {
		slog.Warn("Check Run update skipped - non-GitHub VCS",
			"batchId", batch.ID,
			"vcs", batch.VCS,
			"prNumber", batch.PrNumber,
			"reason", "non_github_vcs")
		return fmt.Errorf("We only support github VCS for modern checks at the moment")
	}
	prService, err := utils.GetPrServiceFromBatch(batch, gh)
	if err != nil {
		slog.Warn("Check Run update failed - could not get PR service",
			"batchId", batch.ID,
			"prNumber", batch.PrNumber,
			"error", err,
			"errorType", fmt.Sprintf("%T", err),
			"reason", "pr_service_unavailable")
		return fmt.Errorf("error getting github service: %v", err)
	}

	ghPrService := prService.(*github.GithubService)
	diggerYmlString := batch.DiggerConfig
	diggerConfigYml, err := digger_config.LoadDiggerConfigYamlFromString(diggerYmlString)
	if err != nil {
		slog.Warn("Check Run update failed - could not load Digger config",
			"batchId", batch.ID,
			"prNumber", batch.PrNumber,
			"error", err,
			"errorType", fmt.Sprintf("%T", err),
			"reason", "config_load_failed")
		return fmt.Errorf("error loading digger config from batch: %v", err)
	}

	config, _, err := digger_config.ConvertDiggerYamlToConfig(diggerConfigYml)
	if err != nil {
		slog.Warn("Check Run update failed - could not convert Digger YAML to config",
			"batchId", batch.ID,
			"prNumber", batch.PrNumber,
			"error", err,
			"errorType", fmt.Sprintf("%T", err),
			"reason", "config_conversion_failed")
		return fmt.Errorf("error converting Digger YAML to config: %v", err)
	}

	disableDiggerApplyStatusCheck := config.DisableDiggerApplyStatusCheck

	isPlanBatch := batch.BatchType == orchestrator_scheduler.DiggerCommandPlan

	serializedBatch, err := batch.MapToJsonStruct()
	if err != nil {
		slog.Warn("Check Run update failed - could not serialize batch",
			"batchId", batch.ID,
			"prNumber", batch.PrNumber,
			"error", err,
			"errorType", fmt.Sprintf("%T", err),
			"reason", "batch_serialization_failed")
		return fmt.Errorf("error mapping batch to json struct: %v", err)
	}
	slog.Debug("Updating PR status for batch",
		"batchId", batch.ID, "prNumber", batch.PrNumber, "batchStatus", batch.Status, "batchType", batch.BatchType,
		"newStatus", serializedBatch.ToCheckRunStatus())

	jobs, err := models.DB.GetDiggerJobsForBatch(batch.ID)
	if err != nil {
		slog.Warn("Check Run update failed - could not get jobs for batch",
			"batchId", batch.ID,
			"prNumber", batch.PrNumber,
			"error", err,
			"errorType", fmt.Sprintf("%T", err),
			"reason", "jobs_fetch_failed")
		return fmt.Errorf("error getting jobs for batch: %v", err)
	}
	message, err := utils.GenerateRealtimeCommentMessage(jobs, batch.BatchType)
	if err != nil {
		slog.Warn("Check Run update failed - could not generate comment message",
			"batchId", batch.ID,
			"prNumber", batch.PrNumber,
			"error", err,
			"errorType", fmt.Sprintf("%T", err),
			"reason", "message_generation_failed")
		return fmt.Errorf("error generating realtime comment message: %v", err)
	}

	var summary = ""
	if aiSummaryEnabled && (batch.Status == orchestrator_scheduler.BatchJobSucceeded || batch.Status == orchestrator_scheduler.BatchJobFailed) {
		summary, err = GenerateChecksSummaryForBatch(batch)
		if err != nil {
			slog.Warn("Error generating checks summary for batch", "batchId", batch.ID, "error", err)
		}
	}

	if isPlanBatch {
		status := serializedBatch.ToCheckRunStatus()
		conclusion := serializedBatch.ToCheckRunConclusion()
		title := "Plans Summary"
		opts := github.GithubCheckRunUpdateOptions{
			&status,
			conclusion,
			&title,
			&summary,
			&message,
			utils.GetActionsForBatch(batch),
		}
		_, err = ghPrService.UpdateCheckRun(*batch.CheckRunId, opts)
		if err != nil {
			slog.Warn("GitHub Check Run API call failed for batch plan",
				"operation", "UpdateCheckRun",
				"batchId", batch.ID,
				"checkRunId", *batch.CheckRunId,
				"prNumber", batch.PrNumber,
				"batchStatus", batch.Status,
				"batchType", "plan",
				"error", err,
				"errorType", fmt.Sprintf("%T", err),
				"reason", "github_api_failed")
		} else {
			slog.Debug("Successfully updated Check Run for batch plan",
				"batchId", batch.ID,
				"checkRunId", *batch.CheckRunId,
				"status", status)
		}

		// Check if plan batch succeeded with zero changes and auto-succeed the apply check
		if batch.Status == orchestrator_scheduler.BatchJobSucceeded {
			allJobsHaveZeroChanges := true
			for _, job := range jobs {
				if job.DiggerJobSummary.ResourcesCreated > 0 ||
					job.DiggerJobSummary.ResourcesUpdated > 0 ||
					job.DiggerJobSummary.ResourcesDeleted > 0 {
					allJobsHaveZeroChanges = false
					break
				}
			}

			if allJobsHaveZeroChanges {
				slog.Info("Plan batch completed with zero changes - auto-succeeding apply check",
					"batchId", batch.ID,
					"prNumber", batch.PrNumber,
				)

				// Find and update the digger/apply check to success
				completedStatus := "completed"
				successConclusion := "success"
				applyTitle := "No changes to apply"
				applySummary := "All plan jobs completed with zero changes. The apply check has been automatically set to succeeded."
				applyMessage := "All terraform plans show no changes:\n\n" + message

				applyOpts := github.GithubCheckRunUpdateOptions{
					Status:     &completedStatus,
					Conclusion: &successConclusion,
					Title:      &applyTitle,
					Summary:    &applySummary,
					Text:       &applyMessage,
					Actions:    nil, // No actions needed since there's nothing to apply
				}

				// Get the digger/apply check run for this commit and update it
				// We need to find it by name since we don't store its ID
				checkRuns, err := ghPrService.GetCheckRunsForCommit(batch.CommitSha)
				if err != nil {
					slog.Warn("Failed to get check runs for commit to update apply check",
						"batchId", batch.ID,
						"commitSha", batch.CommitSha,
						"error", err,
					)
				} else {
					for _, checkRun := range checkRuns {
						if checkRun.GetName() == "digger/apply" {
							_, err = ghPrService.UpdateCheckRun(fmt.Sprintf("%d", checkRun.GetID()), applyOpts)
							if err != nil {
								slog.Warn("Failed to auto-succeed apply check for zero-change plan",
									"batchId", batch.ID,
									"checkRunId", checkRun.GetID(),
									"error", err,
								)
							} else {
								slog.Info("Successfully auto-succeeded apply check for zero-change plan",
									"batchId", batch.ID,
									"checkRunId", checkRun.GetID(),
								)
							}
							break
						}
					}
				}
			}
		}
	} else {
		if disableDiggerApplyStatusCheck == false {
			status := serializedBatch.ToCheckRunStatus()
			conclusion := serializedBatch.ToCheckRunConclusion()
			title := "Apply Summary"
			opts := github.GithubCheckRunUpdateOptions{
				&status,
				conclusion,
				&title,
				&summary,
				&message,
				utils.GetActionsForBatch(batch),
			}
			_, err = ghPrService.UpdateCheckRun(*batch.CheckRunId, opts)
			if err != nil {
				slog.Warn("GitHub Check Run API call failed for batch apply",
					"operation", "UpdateCheckRun",
					"batchId", batch.ID,
					"checkRunId", *batch.CheckRunId,
					"prNumber", batch.PrNumber,
					"batchStatus", batch.Status,
					"batchType", "apply",
					"error", err,
					"errorType", fmt.Sprintf("%T", err),
					"reason", "github_api_failed")
			} else {
				slog.Debug("Successfully updated Check Run for batch apply",
					"batchId", batch.ID,
					"checkRunId", *batch.CheckRunId,
					"status", status)
			}
		}
	}
	return nil
}

// more modern check runs on github have their own page
func UpdateCheckRunForJob(gh utils.GithubClientProvider, job *models.DiggerJob, aiSummaryEnabled bool) error {
	batch := job.Batch
	slog.Info("Updating PR Check run for job",
		"jobId", job.DiggerJobID,
		"prNumber", batch.PrNumber,
		"jobStatus", job.Status,
		"batchType", batch.BatchType,
	)

	if batch.VCS != models.DiggerVCSGithub {
		slog.Warn("Check Run update skipped for job - non-GitHub VCS",
			"jobId", job.DiggerJobID,
			"batchId", batch.ID,
			"vcs", batch.VCS,
			"prNumber", batch.PrNumber,
			"reason", "non_github_vcs")
		return fmt.Errorf("Error updating PR status for job only github is supported")
	}

	if job.CheckRunId == nil {
		slog.Warn("Check Run update skipped for job - CheckRunId is nil",
			"jobId", job.DiggerJobID,
			"batchId", batch.ID,
			"prNumber", batch.PrNumber,
			"jobStatus", job.Status,
			"reason", "checkRunId_nil")
		return fmt.Errorf("Error updating PR status, could not find checkRunId in job")
	}

	prService, err := utils.GetPrServiceFromBatch(batch, gh)
	ghService := prService.(*github.GithubService)

	if err != nil {
		slog.Warn("Check Run update failed for job - could not get PR service",
			"jobId", job.DiggerJobID,
			"batchId", batch.ID,
			"prNumber", batch.PrNumber,
			"error", err,
			"errorType", fmt.Sprintf("%T", err),
			"reason", "pr_service_unavailable")
		return fmt.Errorf("error getting github service: %v", err)
	}

	var jobSpec orchestrator_scheduler.JobJson
	err = json.Unmarshal([]byte(job.SerializedJobSpec), &jobSpec)
	if err != nil {
		slog.Warn("Check Run update failed for job - could not unmarshal job spec",
			"jobId", job.DiggerJobID,
			"batchId", batch.ID,
			"error", err,
			"errorType", fmt.Sprintf("%T", err),
			"reason", "job_spec_unmarshal_failed")
		return fmt.Errorf("could not unmarshal json string: %v", err)
	}

	isPlan := jobSpec.IsPlan()
	status, err := models.GetCheckRunStatusForJob(job)
	if err != nil {
		slog.Warn("Failed to get check run status for job",
			"jobId", job.DiggerJobID,
			"jobStatus", job.Status,
			"error", err)
		return fmt.Errorf("could not get status check for job: %v", err)
	}

	conclusion, err := models.GetCheckRunConclusionForJob(job)
	if err != nil {
		slog.Warn("Failed to get check run conclusion for job",
			"jobId", job.DiggerJobID,
			"jobStatus", job.Status,
			"error", err)
		return fmt.Errorf("could not get conclusion for job: %v", err)
	}

	// Validate status and conclusion before sending to GitHub
	validStatuses := map[string]bool{"queued": true, "in_progress": true, "completed": true}
	validConclusions := map[string]bool{"": true, "success": true, "failure": true, "neutral": true, "cancelled": true, "timed_out": true, "action_required": true, "skipped": true}

	if !validStatuses[status] {
		slog.Warn("Invalid Check Run status detected",
			"jobId", job.DiggerJobID,
			"jobStatus", job.Status,
			"checkRunStatus", status,
			"validStatuses", []string{"queued", "in_progress", "completed"})
	}

	if !validConclusions[conclusion] {
		slog.Warn("Invalid Check Run conclusion detected",
			"jobId", job.DiggerJobID,
			"jobStatus", job.Status,
			"checkRunConclusion", conclusion,
			"validConclusions", []string{"", "success", "failure", "neutral", "cancelled", "timed_out", "action_required", "skipped"})
	}

	slog.Debug("Preparing to update Check Run for job",
		"jobId", job.DiggerJobID,
		"jobStatus", job.Status,
		"checkRunStatus", status,
		"checkRunConclusion", conclusion,
		"isPlan", isPlan)

	// Only pass conclusion to GitHub API when job is completed (non-empty conclusion).
	// GitHub rejects empty string as conclusion - it must be omitted for in-progress jobs.
	var conclusionPtr *string
	if conclusion != "" {
		conclusionPtr = &conclusion
	}

	// Character limit check - GitHub check run text field has a 65535 character limit
	const maxCheckRunTextLength = 65535
	cutOffMsg := "\n[Character limit exceeded, output truncated]"
	wrapper := "```terraform\n" + "```\n"
	maxOutputLength := maxCheckRunTextLength - utf8.RuneCountInString(wrapper)

	if utf8.RuneCountInString(job.TerraformOutput) > maxOutputLength {
		runes := []rune(job.TerraformOutput)
		truncateAt := maxOutputLength - utf8.RuneCountInString(cutOffMsg)
		job.TerraformOutput = string(runes[:truncateAt]) + cutOffMsg
	}

	text := "" +
		"```terraform\n" +
		job.TerraformOutput +
		"```\n"

	var summary = ""
	if aiSummaryEnabled && (job.Status == orchestrator_scheduler.DiggerJobSucceeded || job.Status == orchestrator_scheduler.DiggerJobFailed) {
		summary, err = GenerateChecksSummaryForJob(job)
		if err != nil {
			slog.Warn("Error generating checks summary for job", "jobId", job.DiggerJobID, "batchId", batch.ID, "error", err)
		}
	}

	slog.Debug("Updating PR status for job", "jobId", job.DiggerJobID, "status", status, "conclusion", conclusion)
	if isPlan {
		title := fmt.Sprintf("%v to create %v to update %v to delete", job.DiggerJobSummary.ResourcesCreated, job.DiggerJobSummary.ResourcesUpdated, job.DiggerJobSummary.ResourcesDeleted)
		opts := github.GithubCheckRunUpdateOptions{
			Status:     &status,
			Conclusion: conclusionPtr,
			Title:      &title,
			Summary:    &summary,
			Text:       &text,
			Actions:    utils.GetActionsForJob(job),
		}
		_, err = ghService.UpdateCheckRun(*job.CheckRunId, opts)
		if err != nil {
			slog.Warn("GitHub Check Run API call failed for job plan",
				"operation", "UpdateCheckRun",
				"jobId", job.DiggerJobID,
				"checkRunId", *job.CheckRunId,
				"batchId", batch.ID,
				"prNumber", batch.PrNumber,
				"jobStatus", job.Status,
				"jobType", "plan",
				"error", err,
				"errorType", fmt.Sprintf("%T", err),
				"reason", "github_api_failed")
		} else {
			slog.Debug("Successfully updated Check Run for job plan",
				"jobId", job.DiggerJobID,
				"checkRunId", *job.CheckRunId,
				"status", status)
		}
	} else {
		title := fmt.Sprintf("%v created %v updated %v deleted", job.DiggerJobSummary.ResourcesCreated, job.DiggerJobSummary.ResourcesUpdated, job.DiggerJobSummary.ResourcesDeleted)
		opts := github.GithubCheckRunUpdateOptions{
			Status:     &status,
			Conclusion: conclusionPtr,
			Title:      &title,
			Summary:    &summary,
			Text:       &text,
			Actions:    utils.GetActionsForJob(job),
		}
		_, err = ghService.UpdateCheckRun(*job.CheckRunId, opts)
		if err != nil {
			slog.Warn("GitHub Check Run API call failed for job apply",
				"operation", "UpdateCheckRun",
				"jobId", job.DiggerJobID,
				"checkRunId", *job.CheckRunId,
				"batchId", batch.ID,
				"prNumber", batch.PrNumber,
				"jobStatus", job.Status,
				"jobType", "apply",
				"error", err,
				"errorType", fmt.Sprintf("%T", err),
				"reason", "github_api_failed")
		} else {
			slog.Debug("Successfully updated Check Run for job apply",
				"jobId", job.DiggerJobID,
				"checkRunId", *job.CheckRunId,
				"status", status)
		}
	}
	return nil
}

// jobTokenMatchesJob reports whether presented is the job token issued for
// job. It fails closed when no token was presented or the job spec can't be
// read.
func jobTokenMatchesJob(presented string, job *models.DiggerJob) bool {
	if presented == "" {
		return false
	}
	var spec orchestrator_scheduler.JobJson
	if err := json.Unmarshal(job.SerializedJobSpec, &spec); err != nil {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(spec.BackendJobToken), []byte(presented)) == 1
}
