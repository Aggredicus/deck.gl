# Field Atlas development

Use this process for changes to this fork's standalone app. Follow the root checks.

1. Start with `python photogrammetry/checkpoint.py` and check the latest master
   commit and relevant open PRs. With connector-only access, compare branch tips
   and changed filenames directly on GitHub. Skip work already delivered.
2. Read only relevant functions and failing assertions. Filter logs locally,
   starting with 20 lines per lookup. Expand when evidence requires it.
   Reuse results until inputs change. Avoid duplicate builds and repeated polling.
3. Test each small change. Use focused checks first, then required lint and
   integration checks. Record the result and next action in the commit body.
4. When authorized, stage explicit reviewed paths on an `atlas/*` branch and
   commit before lengthy work. Check all outgoing commits and the origin URL.
   Run `python photogrammetry/checkpoint.py --push` to push committed history
   and verify the remote tip. The helper never stages files or merges.
   Keep client media, local projects, logs and credentials private.
5. With the GitHub connector, commit against the current base and verify the
   branch SHA. Merge tested increments when authorized. Verify master separately
   from deployment. On interruption, resume from the last verified SHA.

Keep updates short. Report the change, evidence, remaining gap and next action.
When usage runs low, save progress before expanding scope.

## Keep verification proportional

- Default to the native checks in PLAN.md. Keep containers off unless explicitly requested. Reuse verified outputs for UI work and check the diff before repeating a reconstruction.
- Filter API responses before displaying them. Select commit IDs, filenames and test conclusions. Avoid printing complete commits, patches, logs or media.
- Report a usage snapshot whenever checking remaining limits. If the API fails, report that once and avoid repeated requests. Track runner time separately from account usage.
