---
name: gh-pr-artifact
description: Work with GitHub pull request artifacts through the gh-pr-artifact CLI, including publishing reports, viewing evidence, updating versions, and deleting artifacts. Use for PR-attached Markdown or HTML evidence, screenshots, and demos; not for Actions run artifacts, PR comments, or descriptions.
---

# PR artifacts

Use `gh pr-artifact <command> --help` for current syntax. The feature is a preview. If the CLI extension is missing, get permission before installing it.

1. Establish the target PR and repository. Use the full PR URL, or pass `--repo OWNER/REPO` with a PR number. List artifacts before changing anything: `gh pr-artifact list PR_URL --commit all` includes artifacts associated with earlier commits. Treat a listing error as an error, not an empty result.
2. Read details and version history with `gh pr-artifact view PR_URL NUMBER`. Confirm the artifact number and creator: editing or deleting by number can affect someone else's artifact.
3. Before a shared write, inspect the report and attachments for secrets, PHI, or accidental disclosure; follow the user's approval requirements. For example, `gh pr-artifact publish PR_URL --name test-report --body-file report.md` publishes a report. An existing artifact of your own with that name is updated, not duplicated.
4. Set `--commit FULL_OID` to the revision actually tested when reporting evidence. Otherwise publication uses the PR head at publish time, which may have changed. Attach images or videos explicitly with `--attach FILE`; links in Markdown alone do not upload files.
5. Check the command result and the saved artifact. Upload failures can leave a partially saved artifact or orphaned uploads: investigate before retrying and report partial success accurately. Share the artifact URL and revision with the user.

Use `edit` for content changes, commit changes, or restoring history. Confirm the exact targets and obtain user approval before `delete`; deletion is irreversible. Do not rename by deleting and recreating an artifact.
