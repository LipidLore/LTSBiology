# Durable proof publisher

The publisher is off by default. Merge the implementation with `.github/merger-dedicated-writer` absent. A repository secret by itself leaves the ordinary merger running.

## Database and canary

1. Apply [migration 028](../supabase/pending-review/028_merger_handoff.sql) to isolated Postgres. Create a dedicated login with connection access to that database and privileges inside `merger_handoff` only. The merger calls the schema's functions with the login's own table and sequence permissions.

   ```sql
   grant usage on schema merger_handoff to oma_merger;
   grant select, insert, update, delete on all tables in schema merger_handoff to oma_merger;
   grant usage, select on all sequences in schema merger_handoff to oma_merger;
   grant execute on all functions in schema merger_handoff to oma_merger;
   ```

2. Set `OMA_WRITER_PG_URL` as a GitHub Actions repository secret. If the endpoint uses a private CA, set the Actions repository variable `OMA_WRITER_PG_CA_PEM` to the provider's public CA certificate in PEM format. For Supabase, use the root certificate for the chosen endpoint. The runner verifies both the server certificate and hostname. From `main`, manually run the **backlog** workflow with **writer_database_preflight** enabled. This checks the connection and schema without starting a publisher.
3. Capture the queue checkpoint, a fixed sample of the oldest eligible revisions, and a baseline for check admission, decisions, publication and credit. Use the normal runner handover so the successor receives the secret. Confirm the previous writer has ended. The successor enforces the shared push gap from `.github/merger-push-gap`, with a minimum of 91 seconds. Keep `tools/merge_by_git` enabled. Set the following controls with a short expiry that fits the successor's job deadline.

   ```text
   .github/merger-review-order       use <expiry-unix-second>
   .github/merger-dedicated-writer   use 16 <expiry-unix-second> 32
   ```

4. Track decisions against new eligible heads, accepted heads waiting to publish, the oldest eligible wait, fresh check delivery, and credit settlement. An underfilled selection logs whether it exhausted the queue or reached the scan limit. Also look at the final successful push size before considering a larger batch.

## Roll back and retire the publisher

1. Remove `.github/merger-dedicated-writer` from `main` to stop new handoffs. Keep the database secret and CA available while the old merger reconciles any staged push against Git, settles credits, and returns pending reviews to the ordinary queue. Keep the normal publication cooldown. If the database is unavailable during this step, recover connectivity before retiring the publisher.
2. Once drained, coordinate a normal handover so the previous publisher process is stopped and has saved its final checkpoint. Keep the activation control absent. Fetch the remote `merger-state` checkpoint written after the drain and extract its files into a fresh temporary directory. Record the current `merger-writer-owner` SHA. Use the same DB connection environment as the writer to validate the saved snapshot. For a custom CA outside Actions, point `OMA_WRITER_PG_CA_FILE` at its absolute path.

   ```sh
   checkpoint=$(mktemp -d)
   git fetch origin refs/heads/merger-state
   git archive FETCH_HEAD queue.tsv done.list writer-turns.tsv | tar -x -C "$checkpoint"
   python3 -I tools/writer_admission.py verify-teardown "$checkpoint"
   ```

3. The check requires closed admission, no staged attempt or pending reviews, settled credits and cooldown, and a saved queue row with its filing-order claim or a terminal exact-head receipt for every returned review. Confirm the checkpoint and observed owner are still current and the publisher remains stopped. Delete only the owner SHA you verified. If the lease fails, recheck the state before any retry.

   ```sh
   git push "--force-with-lease=refs/heads/merger-writer-owner:$observed_owner_sha" \
     origin :refs/heads/merger-writer-owner
   ```

4. Verify the owner ref is absent, then start a fresh ordinary merger and check its checkpoint, exact-head receipts, and credit recovery. Remove the Actions secret only after the ordinary merger has resumed. Keep the database and checkpoint until recovery is confirmed.
