# The Oracle host: runbook

The how of `docs/postgres-store-design.md` §7, §7.1 and §7.2: one OCI Ampere
(aarch64, Ubuntu) instance running both deployments' APIs, one Postgres 17
cluster per deployment on unix sockets, and the hub in its own database in
mainnet's cluster. The scripts are in `scripts/oracle-host/`.

**app.zoldhq.com runs here; zoldhq.com does not yet** (its plan: "Testnet cut-over" below). `provision.sh
mainnet` ran on the owner's instance (Ampere A1, Ubuntu 24.04, Frankfurt):
the cluster `17/mainnet` on a loop-mounted image, `stanza-create` and `check`
against `repo1` (OCI Frankfurt) and `repo2` (Cloudflare R2), the database
step and `check.sql`, the units and timers, a full backup to each
repository, WAL archiving and the daily dump to R2. Also run on mainnet:
every alert once, reaching `ALERT_URL`; the one-repository-down test
(design §7); a dump that the dump credential could neither overwrite nor
delete (R2's bucket lock answered 409); and the cut-over below, with
`zold-api@mainnet`, `cloudflared-zold-mainnet` and `zold-deploy@mainnet.timer`
following `production`. Mainnet's `TRANSF_RPC_URL` is Pocket's public
`https://base.api.pocket.network`: `mainnet.base.org` refuses `eth_getLogs`.
Not run yet: listing the dump with a read-only credential, a restore
drill, and anything for testnet.
Everything marked S7b below needs the owner's host and account.

## Files

| File | What |
|---|---|
| `provision.sh <dep> [--rebuild]` | The whole host half of one deployment, idempotent. `render` writes only the Postgres config files |
| `database.sql`, `check.sql` | The database step (roles, databases, CONNECT grants, limits) and its checks; run by `provision.sh` and after every restore |
| `table-check.sql` | The table check: per table, row count and SHA-256 over `to_jsonb` text sorted `COLLATE "C"`, under fixed session settings |
| `watchdog.sql` | Ends `hub_app` sessions past twice their timeouts |
| `pgops.sh <dep>-<job>` | `alerts` (every minute), `watchdog` (10 s), `dump` (daily), `backup` (daily) |
| `deploy.sh <dep>` | The pull loop on `production` |
| `toolchain-check.sh` | Node 22.23.4 linux-arm64, `npm ci --omit=dev`, every native file aarch64 |
| `host.env.example` | Owner input; filled at `/etc/zold-host/host.env` (root, 600) |
| `systemd/` | `zold-api@`, `zold-hub`, `zold-deploy@` and its timer, `zold-pgops@` and the `zold-pg-*@` timers |

Names (all from `lib.sh`), for `<dep>` = `mainnet` | `testnet`:

| | mainnet | testnet |
|---|---|---|
| cluster OS user and superuser | `pg-mainnet` | `pg-testnet` |
| socket directory, port | `/run/postgresql-mainnet`, 5432 | `/run/postgresql-testnet`, 5433 |
| data directory (own volume) | `/srv/pg/mainnet/data` | `/srv/pg/testnet/data` |
| dump spool (same volume) | `/srv/pg/mainnet/dump-spool` | `/srv/pg/testnet/dump-spool` |
| API OS user → role | `zold-mainnet` → `zold_app` | `zold-testnet` → `zold_app` |
| deploy OS user → role | `zold-deploy-mainnet` → `zold_owner` | `zold-deploy-testnet` → `zold_owner` |
| hub OS user → role | `zold-hub` → `hub_app` | `zold-hub-testnet`, only with `HUB_TESTNET=1` |
| socket group | `zold-mainnet-db` | `zold-testnet-db` |
| pgBackRest | `/etc/pgbackrest/mainnet.conf`, stanza `zold-mainnet` | `…/testnet.conf`, `zold-testnet` |
| API environment, port | `/etc/zold/mainnet.env`, 3000 | `/etc/zold/testnet.env`, 3001 |
| chain addresses | `/etc/zold/mainnet.deployments.json` | `/etc/zold/testnet.deployments.json` |

## Owner input

Not in the repository, never committed, each with an age-encrypted copy off
the host:

- The OCI account, its region and second region, and the instance (Ampere
  A1, Ubuntu, aarch64) with one block volume per cluster mounted on
  `/srv/pg/<dep>`. Where the free tier has no block storage left, a
  preallocated ext4 image (root 600; `mkfs.ext4 -m 0 -E nodiscard`, then
  `fallocate` to its full size, since a discard leaves it sparse) loop-mounted from
  `/etc/fstab` with `loop,noatime,nofail,X-fstrim.notrim` does the same job:
  provision checks only that `/srv/pg/<dep>` is a filesystem of its own, and
  the free-space alerts and the cap are then the cluster's. `X-fstrim.notrim`
  keeps the weekly trim from punching holes in the image, so its space stays
  reserved on the boot disk (check: `fstrim -av --dry-run` skips it, and
  `du --block-size=1` of the image equals its size); `nofail` keeps a broken image from stopping the
  boot, and the cluster still waits for the mount. The OCI security list opens
  only SSH.
- A tenancy limited to one region keeps the second copy outside OCI, on
  Cloudflare R2: `<DEP>_REPO2_ENDPOINT` and `<DEP>_DUMP_ENDPOINT` set to
  `<account id>.r2.cloudflarestorage.com`, their region `auto`, and
  `<DEP>_REPO2_S3_KEY`/`_S3_SECRET` an R2 token scoped to that bucket. An R2
  token cannot be create-only, so the dump bucket's bucket lock rule (14
  days) is what keeps the host from deleting or overwriting a dump, and a
  lifecycle rule deletes dumps after 30 days. The pgBackRest bucket has no
  lock, because `expire` deletes. One R2 PUT is capped at 5 GiB, so the dump
  tar must stay under that; the first step on R2 is `pgbackrest stanza-create`
  and `check` against the real bucket.
- Per deployment: the two pgBackRest buckets and an OCI user with a policy
  for those two only (its customer secret key); the repository passphrase;
  the dump bucket in the second region with a 14-day time-bound retention
  rule (unlocked) and a 30-day lifecycle delete, and a key that may create
  and read objects there, not overwrite or delete (on OCI; on R2 the bucket
  lock enforces that, above).
- `OCI_NAMESPACE`, `OWNER_AGE_RECIPIENT` (public key), `ALERT_URL`
  (`https://` only; provision refuses another scheme).
- `/etc/zold/<dep>.env`: the deployment's environment, plus `DATABASE_URL`,
  `TRANSF_DB_PATH`, `TRANSF_API_PORT` (`host.env.example` lists them), no
  `export` lines (a systemd `EnvironmentFile`). `host.env` holds assignments
  only: provision and the jobs refuse `export`, `declare`, `readonly`, `set`
  or `eval` in it.
- `/etc/zold/<dep>.deployments.json` (root, 600): the deployment's
  `deployments.json` (a lease writes it from an environment variable). `production` carries none, and
  `/api/health` needs it, so the deploy copies it into every release.
- The Cloudflare tunnel token for `cloudflared service install`.
- For drills: an OCI user with a read-only credential (read and list) on the
  pgBackRest and dump buckets, and an R2 Object Read only token for the
  buckets on R2.

## Provisioning (S7b)

On the instance, from a checkout of main:

```bash
sudo install -d -m 700 /etc/zold-host
sudo install -m 600 scripts/oracle-host/host.env.example /etc/zold-host/host.env  # then fill it
sudo scripts/oracle-host/provision.sh mainnet
sudo scripts/oracle-host/provision.sh testnet
scripts/oracle-host/toolchain-check.sh
```

`provision.sh` refuses before it makes anything when a value it needs is
unset, the volume is not mounted, or the host is not aarch64. It checks the
PGDG key by fingerprint and Node and age by SHA-256, makes the cluster with
`--encoding=UTF8 --locale=C.UTF-8 --data-checksums`, writes `pg_hba.conf` (the
cluster's OS user first, then one line per database naming its two roles,
then reject), `pg_ident.conf` and `conf.d/zold.conf` (`listen_addresses = ''`,
`reserved_connections = 10`, archiving to pgBackRest every 60 s), runs
`stanza-create` and `check`, the database step and `check.sql` (fed on
stdin: psql runs as the cluster's OS user, who need not read the checkout),
adds a drop-in to the cluster's unit (`PIDFile=` in the socket directory,
`RequiresMountsFor=` the volume; the PID file path is the first thing to
confirm on the host), installs the
units and timers, drops TCP 5432-5433 in iptables, and fails if anything
other than sshd listens on a public address (loopback and the `tailscale0`
interface, the owner's tailnet, are not public). The package makes
`/var/spool/pgbackrest` and `/var/log/pgbackrest` `postgres:postgres 750`;
provision makes them root's 755 so `pg-<dep>` can reach its own directory.

Then `cloudflared service install <token>`, with the tunnel's ingress for
each hostname at `http://127.0.0.1:<API port>`.

A re-run changes only what differs. It never lifts a hub write stop.

The volume root `/srv/pg/<dep>` is `root:root 755`: `data/` is
`pg-<dep>`'s, `dump-spool/` is root's at 700. The dump job writes the spool as
root, by path, so `pg-<dep>` owns no directory on the way and cannot plant a
link there; `pg_dump` writes only into a pipe the job reads. The dump refuses
a volume root or spool that is not root's, or a spool that is a link. A
volume provisioned with an older `provision.sh` (root `pg-<dep>`'s) is taken
back by the next run: the root is chowned, and a spool that is a link or not
root's is removed (`rm` removes a link, not its target). Until then the dump
alerts and refuses.

## Deploys

`zold-deploy@<dep>.timer` runs `deploy.sh` every two minutes. While
`/etc/zold/<dep>.env` or `/etc/zold/<dep>.deployments.json` is missing it
stages nothing and alerts, once per 30 minutes per file; the first run after both are in place deploys and starts
the API. On a new commit on the public `production` branch it makes a
release directory, copies in `deployments.json` (640, the deploy group,
which the API user is in; the unit's `UMask=0027`), runs `npm ci --omit=dev`,
stops the API, runs `npm run db:migrate -- apply` as
`zold_owner` (then `zold_grant_app('zold_app')`), points `app` at the
release, starts the API and waits three minutes for `/api/health`. Nothing
on GitHub holds a credential for the host. `production` only moves forward;
a commit that does not descend from the running one is refused.

Every write under `/srv/zold/<dep>` (the release, `deployments.json`, the
`app` link, pruning) runs as the deploy user, never as root, and root
refuses a `releases` that is not a directory or an `app` that is not a link
to `releases/<commit>`. Any failure alerts, including a failed fetch or
`npm ci`. The health probe uses the API env file's last `TRANSF_API_PORT`,
else its last `PORT`, else 3000.

**Fix forward after a migration.** A release that fails its health check is
rolled back, and skipped, only if its deploy applied no migration. Once a
migration has applied, an older build refuses to start
(`assertSchemaCurrent` refuses a schema ahead of the code), so the deploy
alerts and leaves the new release in place: the fix is a new commit on main,
never a redeploy of an older build or a hand-edited schema.

## Cut-over (S8, at the owner's time)

The steps of design §6. Mainnet has run them all except the restore drill
of step 1, which it still owes (`docs/status.md`); testnet is next. Each
deployment is imported: accounts, Safes, passkeys and IBANs carry over, and
no one signs up again.

1. Preconditions: `check:pg` on the release's commit against a scratch
   Postgres 17 (the host's `pg_hba` rejects its temporary roles and
   databases, by design), `npm run preflight` with the deployment's environment, one restore
   drill passed (below), the S5 report run on a copy of that deployment's
   `db.json` with no blocking finding.
2. Drain (§6 step 2), then stop the API on the lease.
3. Copy `db.json` off the lease with `scripts/backup-db.sh`; keep the lease
   and its volume, stopped, until the owner closes it.
4. On the host, as the deploy user:
   `DATABASE_URL=postgresql://zold_owner@/zold?host=/run/postgresql-<dep>&port=<port> npm run pg-import -- import <db.json>`
   (it verifies counts and hashes both ways before its `COMMIT`). Any
   mismatch: stop, start the lease again on its `db.json`.
5. Set `STORE_BACKEND=postgres` in `/etc/zold/<dep>.env`,
   `systemctl start zold-api@<dep>`, wait for `/api/health`, then point the
   tunnel's hostname at the host's `cloudflared`.
6. Smoke (§6 step 7). No money moves in the smoke.
7. Rollback: design §6, "Rollback" (`zold_app` `NOLOGIN`, export with
   `pg-export`, a JSON API on that `db.json`; with the lease closed, as
   mainnet's is, on a new lease or host).

## Testnet cut-over: zoldhq.com (plan, the owner's to approve)

zoldhq.com (Base Sepolia, Monerium sandbox) still runs the JSON store on
its Akash lease, which follows `production` and keeps `/data/db.json` (and
`/data/backups/`, up to 30 plaintext copies) on the lease volume. Closing
the lease deletes every account, so the lease stays up until step 9. The
owner runs or approves every step that touches the host, the lease or the
tunnel. The JSON backend is deleted from the code only after step 8.

The hostname stays `zoldhq.com`: its users' passkeys are bound to that RP
ID, so a move to another name would lock them out. Only the tunnel's
connector moves.

1. **Host half.** As for mainnet, on `oracle-arm`: the `/srv/pg/testnet`
   volume (or loop image), the `TESTNET_*` values in `host.env`,
   `provision.sh testnet`, `toolchain-check.sh`, `pgbackrest check` and a
   first full backup to each repository, each alert once. `HUB_TESTNET=0`.
2. **Restore drill.** One drill of the testnet cluster (above), before it
   holds data. This is also the first timed testnet rebuild the recovery
   target asks for.
3. **API environment.** `/etc/zold/testnet.env`: the lease's environment
   (the values in the owner's `.env.age`, not `.env.mainnet.age`) plus
   `STORE_BACKEND=postgres`,
   `DATABASE_URL=postgresql://zold_app@/zold?host=/run/postgresql-testnet&port=5433`,
   `TRANSF_DB_PATH=/var/lib/zold-testnet/db.json` (only its directory is
   used, for the operator enrolment file) and `TRANSF_API_PORT=3001`.
   `/etc/zold/testnet.deployments.json`: the lease's `deployments.json`
   (chain 84532). With both in place the deploy timer starts the API on the
   empty, migrated database: keep the tunnel on the lease until step 7.
   Stop `zold-api@testnet` again before step 6.
4. **Preconditions.** `check:pg` on the commit `production` points at;
   `npm run preflight` with the testnet environment.
5. **Report on an early copy.** On the lease shell, `scripts/backup-db.sh`
   (age-encrypted; needs `age` and the recipients there). Decrypt it as in
   step 7 and run `npm run pg-import -- report /run/zold-import/db.json`
   (no database needed), then `rm` it. Any blocking finding is fixed on the
   lease before the downtime.
6. **Drain and stop.** No transfer, crypto send or safe op in a non-final
   state, no no-reference SEPA transfer waiting (design §6 step 2). Stop the
   API on the lease so that `start.mjs` does not start it again (the owner
   stops it the way mainnet's was stopped); keep the lease and its volume.
   Take the final `scripts/backup-db.sh` copy.
7. **Import.** Copy the final `.age` to the host. Decrypt it on the owner's
   machine and stream it over SSH into an owner-only file on a tmpfs
   (`/run/zold-import/db.json`, the deploy user's, mode 600), since
   `pg-import` reads the file twice. As `zold-deploy-testnet`:
   `DATABASE_URL=postgresql://zold_owner@/zold?host=/run/postgresql-testnet&port=5433 npm run pg-import -- import /run/zold-import/db.json`,
   then `verify` on the same file. Then `rm` it. A mismatch: stop, and
   start the lease again on its `db.json`.
8. **Switch.** `systemctl start zold-api@testnet`, wait for
   `/api/health`, install the host `cloudflared` for the zoldhq.com tunnel
   (the lease's tunnel token, as mainnet did) and stop the lease's
   `cloudflared`, so the tunnel has one connector. Smoke: passkey sign-in
   on zoldhq.com, balances, the last transfers, the admin audit on
   admin.zoldhq.com. No money moves.
9. **Close.** The lease (and its plaintext `/data/backups/`) is closed only
   at the owner's word. Rollback until then: point the tunnel back at the
   lease and start its API on its `db.json`, while Postgres has taken no
   write.

After step 8 the code change that deletes the JSON backend can merge:
`pg-import` (it reads `db.json` through the JSON store's loader), `pg-export`
and the JSON rollback above go with it, and rollback is a point-in-time
restore. `TRANSF_DB_PATH` then names only the data directory, renamed in the
same change, which edits both `/etc/zold/<dep>.env` files.

## Host loss and rebuild

Target (the owner's, design §7.1): service back within 4
hours of the decision to rebuild, losing at most the last minute of writes
while archiving keeps up. Mainnet first, testnet the same way after.

1. New Ampere A1 instance, same image, same or second EU region; one block
   volume per cluster mounted on `/srv/pg/<dep>`. A tenancy limited to one
   region has no second OCI region to launch in while its home region is
   down: then any Ubuntu aarch64 host elsewhere (provision needs only that),
   restored from `repo2` on R2. With `<DEP>_REPOS=2` on R2, its own key and the dump
   on R2, `host.env` needs no `OCI_NAMESPACE` and no shared S3 key. The old instance, if it returns, stays
   stopped.
2. Restore `/etc/zold-host/host.env` from the owner's copy. If a region is
   gone, set `<DEP>_REPOS` to the reachable repository only.
3. `sudo scripts/oracle-host/provision.sh <dep> --rebuild`: everything up to
   the cluster and the pgBackRest config, then the cluster is left stopped and
   no stanza is created (a fresh `initdb` has another system id).
4. `sudo -u pg-<dep> pgbackrest --config=/etc/pgbackrest/<dep>.conf --stanza=zold-<dep> --delta restore [--repo=<n>] [--type=time --target="<T>" --target-action=promote]`.
   A timed restore without `--target-action=promote` pauses at the target,
   and step 5's `stanza-create` and `check` then fail on a cluster still in
   recovery.
5. `sudo scripts/oracle-host/provision.sh <dep>`: starts the cluster, waits
   until `pg_is_in_recovery()` is false (a restore replays WAL in hot
   standby, which already takes connections; after 30 minutes,
   `PROMOTE_WAIT_S`, it stops and says so), `stanza-create` and `check` (archiving from the new host before it takes
   a write), the database step and `check.sql` (roles, attributes,
   `CONNECT` only to each database's two roles, the hub's limits, the app
   role's grants equal `zold_grant_app`'s). A repository left out in step 2
   is added back with a new stanza in a reachable region and a full backup
   (`pgops.sh <dep>-backup`) before it counts.
6. Restore `/etc/zold/<dep>.env` and `/etc/zold/<dep>.deployments.json`;
   `cloudflared service install <token>`; the deploy timer's next run checks
   out `production` and starts the API. `npm run
   preflight`. Smoke.

**Both repositories lost:** steps 1-3, then start the cluster
(`systemctl start postgresql@17-<dep>`), fetch the latest object from the
dump bucket and decrypt it with the owner's age key, which is never on the
host. As `pg-<dep>`: load `globals.sql` with the `CREATE ROLE "pg-<dep>";`
line filtered out (`grep -vx`) under `ON_ERROR_STOP=1`; for each database in
the dump, `CREATE DATABASE <db> OWNER <owner> CONNECTION LIMIT 0`,
`REVOKE CONNECT ON DATABASE <db> FROM PUBLIC`, `pg_restore --role=<owner> -d <db>`,
then `table-check.sql` on it, compared with that database's `.check` file.
Then step 5 (it re-applies the revokes, grants and limits; a restore without
`--create` carries none) and step 6. Everything after the dump's time is
lost: the reconciler reports the drift, and the owner tells the users the
window.

## Restore drill (S7b, then monthly per cluster)

Onto a new instance, never the running host, with the read-only credential.
`repo1` and `repo2` in alternate months; every third month the latest dump
instead (the both-repositories-lost path, compared with the dump's own check
files).

1. On the live host, per database: open a `REPEATABLE READ` transaction
   whose first statement is `SELECT pg_current_wal_lsn()`, then run
   `table-check.sql` in it. Keep the LSN and the lines.
2. On the drill instance, with a `host.env` whose S3 keys are all the
   read-only ones: the shared `<DEP>_S3_KEY`/`_SECRET` and every
   `<DEP>_REPO<n>_S3_KEY`/`_SECRET` (on R2, a read-only token), or a live
   key stays in the drill's `pgbackrest.conf`: rebuild steps 1-4 with `--type=lsn
   --target=<Zold's database's LSN> --archive-mode=off`, and `pgbackrest stop`
   before Postgres starts (no `archive-push`, `backup` or `expire` there).
   Start Postgres; do not start the API (a restored mainnet API would run
   the sweeps against real partners).
3. `table-check.sql` on Zold's database; compare with step 1. On mainnet,
   stop Postgres, restore again with `--delta --type=lsn --target=<hub's LSN>`,
   and compare `hub`.
4. A mismatch gets one re-run at a new LSN: a commit record can precede the
   LSN and not yet be visible to the step-1 snapshot. A second mismatch is a
   finding.
5. Log on the board: repository, LSNs, and the time from "instance
   requested" to "check passed". Delete the instance.

The service part of the target is timed on testnet: once before the
cut-over, then quarterly, testnet is rebuilt for real (its old API stopped
first), the tunnel moved and the smoke run; log "instance requested" to
"smoke passed".

## The hub: write stop and hub-only restore

**Stop.** `zold-pg-alerts@mainnet` sets `ALTER DATABASE hub CONNECTION
LIMIT 0` and ends `hub_app`/`hub_owner` sessions when `hub` passes
`HUB_SIZE_STOP_MB` or the volume drops under 15 % free. Zold keeps writing.
**Lift**, by hand, as `pg-mainnet`, once the cause is fixed:
`ALTER DATABASE hub CONNECTION LIMIT 25` (never `-1`).

**Hub-only restore.** Never a cluster PITR: that rewinds Zold's money state.

1. `systemctl stop zold-hub`.
2. Record the live `hub`'s limit:
   `SELECT datconnlimit FROM pg_database WHERE datname = 'hub'`. If `hub` is
   gone, the recorded value is 0 (fail closed).
3. Get a dump of `hub`: the last daily dump, or a PITR of the cluster to the
   chosen time on a scratch instance (the drill's read-only path) and a
   `pg_dump -Fc -d hub` there, with its table check.
4. As `pg-mainnet`: `ALTER DATABASE hub RENAME TO hub_broken_<date>` (kept
   until the owner drops it), then
   `CREATE DATABASE hub OWNER hub_owner CONNECTION LIMIT 0` and
   `REVOKE CONNECT ON DATABASE hub FROM PUBLIC`, so `hub_app` cannot connect
   to a half-restored database. Superusers are exempt from the limit.
5. `pg_restore --role=hub_owner -d hub <dump>`, then `table-check.sql` on
   `hub` against the dump's check.
6. `HUB_LIMIT=<recorded> scripts/oracle-host/provision.sh mainnet`: the
   database step sets exactly the recorded limit and `check.sql` expects it.
7. `systemctl start zold-hub`. If the recorded limit was 0, the hub stays
   stopped until the owner lifts it as above. Tell the hub's agents which
   window they lost.

## What S7b still has to do on the host

On mainnet, done: provisioning, `pgbackrest check` and a first full backup
to each repository, the one-repository-down test, the alerts, and the
dump-lock refusal. Testnet has done none of it.

- Provision both clusters; the toolchain check on the host.
- `pgbackrest check` against both repositories; a first full backup to each.
- The one-repository-down test: block `repo2` (an iptables drop to its
  endpoint), write, watch `pg_wal`, `pg_stat_archiver` and the alerts; record
  in design §7 whether a segment in `repo1` only is reported archived.
- Each alert fires once (archiver failure, backlog, disk, `pgbackrest check`,
  hub size and stop) and reaches `ALERT_URL`.
- A dump object: the first daily dump (`pgops.sh <dep>-dump`) is uploaded
  and listed with the read-only credential, and the dump credential is
  refused an overwrite and a delete (on R2, by the bucket lock). On R2 this
  is the only test of the dump's own upload: `pgbackrest check` uses another
  client and bucket. On mainnet, the listing has so far used only the dump
  credential, not a read-only one.
- The first restore drill and the first testnet rebuild, timed against the
  target.
- The console check for an idle-reclamation notice on the instance.
