# Review a chat's changes before opening a pull request

**Decision** — Give each chat one working branch. Push committed changes after each successful turn. Save a review in Cloud Worker and open a GitHub pull request only when the user explicitly confirms it. Apply this default to dashboard and issue-comment tasks.

## User experience

1. **Work.** The chat shows the source and target branches. When the first change reaches GitHub, show “Branch pushed · No PR yet” and a link to the branch. A question that produces no edits should leave no remote branch.
2. **Review.** The existing Changes tab opens the cumulative diff against the target branch. Show the turn, short commit ID, file list, additions and deletions, line numbers, and collapsible file sections. Mark renames, deletions, binary files and omitted content. Preserve whitespace and keep raw diff download available.
3. **Iterate.** During the warm window, the user can request changes in the same chat. While another turn runs, keep the previous review visible with its turn number. Disable publication until the queue drains and the latest result is saved.
4. **Leave.** Finish session releases the VM without opening a PR. Automatic expiry does the same. A “Ready for review” entry in history reopens the saved changes, even after a server restart when using PostgreSQL.
5. **Publish.** Open a form with editable title and description, a draft option where supported, the fixed target branch and the reviewed commit. Omit raw prompts, logs and patches from the default description. On a completed chat, confirm with **Create PR**. During warm idle, use **Finish session and create PR** with an explicit note that the chat will stop accepting edits. After success, show **View PR** in the chat and history.

The combined action protects the reviewed PR from queued edits. If GitHub creation fails after the session finishes, keep the review and form available for retry. To revise a saved review, select a line number in Changes to add the file and line to the composer, or type a follow-up directly.

### Continuing after the sandbox expires

For a verified push, the owner can send a new request through `POST /api/tasks/:id/resume`. Check the saved revision, current GitHub access and live branch head before accepting it. If the task already has a PR, require explicit confirmation to update that open PR. Do not resume a closed or merged PR. A conditional task update prevents a simultaneous PR request or a second restart from taking the same review.

Queue a fresh sandbox for the same chat. Clone the working branch, verify the commit again and fetch the target branch. Keep the original prompt, turn numbering, usage totals and chat history. The new VM receives the original task and up to eight recent conversation entries alongside the new instruction. Provider session files from the old VM are unavailable. Replaying prior messages must not close the current event stream.

“Offline” means independent of a running sandbox. Viewing a saved review requires access to Cloud Worker, but does not require a live GitHub comparison. Publishing requires GitHub. True disconnected browsing would need explicit local storage, privacy and sign-out policies for private source code.

## Implementation and design targets

The [worker](file:///E:/personal%20projects/cloud-worker/apps/server/src/queue/task-worker.ts) calls the [review capture helper](file:///E:/personal%20projects/cloud-worker/apps/server/src/queue/branch-review.ts) after each successful turn. The [Changes tab](file:///E:/personal%20projects/cloud-worker/apps/web/src/components/TaskWorkspace.tsx) loads the patch on demand. The [metadata generator](file:///E:/personal%20projects/cloud-worker/apps/server/src/github/pr-metadata.ts) queries the sandbox before teardown. The [review service](file:///E:/personal%20projects/cloud-worker/apps/server/src/github/review.ts) coordinates explicit publication and resumption.

Keep code editing, tests, Git operations on the workspace and metadata capture inside the existing VM. Run review reads and PR creation in the control plane. Neither operation should enqueue an agent task, call a model, or provision a VM.

### 1. Define a saved review

Start with [shared task contracts](file:///E:/personal%20projects/cloud-worker/packages/shared/src/task.ts), [events](file:///E:/personal%20projects/cloud-worker/packages/shared/src/events.ts) and [GitHub inputs](file:///E:/personal%20projects/cloud-worker/packages/shared/src/github.ts). Keep execution status independent from review and publication. A completed task can have a failed push, an empty diff, or a ready branch.

| Record | Minimum information |
| --- | --- |
| Task | Existing owner, repository, installation, target branch, working branch and execution state |
| Latest review | Revision ID, turn, capture time, resolved base tip, merge base, local head, file summary, cumulative patch, completeness and suggested PR text |
| Delivery | Last confirmed remote head, push result and actionable failure reason |
| Publication | Pending request for a specific revision, or linked PR number, URL and state |

Keep only the latest cumulative patch for the first release. Preserve the last confirmed remote commit separately when a newer push fails. Replace the review atomically and invalidate stale form submissions. A no-op follow-up can reuse the same revision. A full revert must clear the previous diff and make the review ineligible, even if commits still exist.

Use PostgreSQL for persistence and mirror the contracts in memory. State explicitly that memory mode loses reviews on restart. Keep large patches out of history lists and new stream logs. Send a revision and summary, then load the patch on demand through an owner-scoped `GET /api/tasks/:id/changes`. Preserve old diff events and existing PR links for historical chats. An old patch without verified commit information is view-only until verified. Apply the task's access and deletion rules to saved source code.

### 2. Separate saving from pushing

- Verify the requested checkout and record its resolved commit, including a pinned starting commit when provided. Check staging, commit success, branch identity and a clean working tree. Include commits made directly by the agent.
- Capture the three-dot diff, file manifest, merge base and PR suggestions before teardown. [GitHub shows changes from the merge base to the branch tip](https://docs.github.com/en/pull-requests/reference/branches#three-dot-and-two-dot-git-diff-comparisons). A last-commit fallback or partial working-tree diff must be labeled incomplete.
- Save the review as pending, push the task branch when its head changed, then confirm the remote commit and record the result. Push a revert to an existing branch even when the net diff is empty. Keep the current warm timeout, session ceiling and queued follow-ups.
- Remove automatic PR creation from the worker. Never treat a missing PR URL as an instruction to open one. A session ending must not erase a PR link saved by another request.
- For issue-comment tasks, include an owner-accessible review link and explain that publication is manual. Update onboarding, the walkthrough, README and the engineering guide's automatic PR rule when shipping.

### 3. Create the PR on demand

Add an authenticated `POST /api/tasks/:id/pull-request` accepting the reviewed revision, expected head, title, body, draft preference and explicit finish choice for a warm chat.

1. Derive both branches, repository and installation from the owned task. Recheck the current repository installation, user write access and GitHub App permissions. Share the worker's existing access checks. Use the server's installation client to open the PR.
2. Claim the revision atomically. Coordinate that claim with prompt acceptance and queue dispatch. If a prompt wins, return a conflict and keep the session running. If publication wins, reject further prompts and wait for clean completion. Run eligibility checks before ending the session wherever possible.
3. Reconcile any existing PR for the exact repository, head and base. Return a matching open PR on retries. Show an existing closed or merged PR and require a separate decision before creating another. Check again after a timeout or ambiguous GitHub response.
4. Require a complete, nonempty review and a matching confirmed remote head. Recheck live branch refs and the merge base. A newer target tip alone need not invalidate the review. A changed head or merge base requires a refreshed comparison and fresh confirmation. Never force-push to restore a review.
5. Use [GitHub's create pull request endpoint](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request). It accepts branch names, so an external push can race the final check. Verify the returned PR head and flag any mismatch immediately with the PR link. Persist the result and return it directly to update the UI, even when the chat's event stream has closed. Recover abandoned claims by reconciling with GitHub before retrying.

## Failure handling

| Situation | User-visible outcome |
| --- | --- |
| No net changes | Show “No changes to publish” and hide the creation action. |
| Commit or push failed, or no connected remote | Show the saved patch if available, distinguish unpushed work, and offer a warm retry or download. Never publish the older remote version as the latest turn. |
| Branch deleted or access revoked | Explain why publication is unavailable. Offer reconnection or branch recovery where possible. |
| Later turn failed or was cancelled | Label the last saved turn. Keep it readable and prevent automatic publication of an earlier result. |
| Oversized or incomplete comparison | Show omitted files and a GitHub comparison link. Require a complete refreshed review before in-app creation. GitHub's [comparison API](https://docs.github.com/en/rest/commits/commits#compare-two-commits) lists at most 300 changed files. |
| PR request failed after push | Preserve the branch and review. Retry only the GitHub operation after checking for an existing PR. |

## Benefits and costs

Users can explore an idea, request several edits and choose which work reaches reviewers. They can release the VM and come back later. This avoids premature PR notifications and PR-triggered checks for discarded work. The current PR call already runs on the server, so the main compute benefit comes from ending idle sessions sooner.

Branches remain visible to people with repository access, including everyone on a public repository. [Push-triggered workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#push) may still run. Abandoned branches and stored patches need lifecycle management. Keep branches by default. Later, offer explicit cleanup after checking for external commits and open PRs.

## Rollout and acceptance

1. Ship backward-compatible shared schemas, storage and a read endpoint. Test both repositories and old tasks. Store review metadata on new turns before switching publication behavior.
2. Ship the manual endpoint, session coordination and Changes UI together. Enable manual publication for new tasks only once the full path works. Preserve existing linked PRs. Never open a backlog of PRs on migration or rollback.
3. Verify a two-turn chat with one branch and zero PRs. Finish or expire the VM, restart the server with PostgreSQL, reopen the review and create exactly one PR for the reviewed head. Assert zero new sandbox starts and zero model calls. Repeat with simultaneous clicks, a queued prompt, a stale tab, external pushes, a moved target, an empty revert, a failed push, revoked access and a lost GitHub response.
4. Track time from first saved review to PR, share of reviews reopened after expiry, push failures, stale reviews, duplicate PRs and VM starts during review or publication. Track metadata only.

**Current scope** — The first version stores one cumulative patch, the merge base, the working and pushed heads, suggested PR text and delivery state. It links the PR by URL. It does not retain per-turn patches, sync PR status continuously, or refresh externally modified diffs automatically. Legacy chats without a verified push retain their existing diff and PR link. Large or incomplete patches require review on GitHub.

**Next enhancements** — Compare turns, collect several inline review comments, refresh external changes in the inspector, then add optional branch cleanup and repository-specific automation preferences.
