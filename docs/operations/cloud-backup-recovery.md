# Cloud backup and recovery runbook

## Scope

The browser's verified JSON backup protects the local application records and binary media exported by the backup workflow. It is not a backup of the PostgreSQL service or the Cloudflare R2 bucket, and a successful workspace migration does not establish disaster recovery for either service.

## PostgreSQL recovery

Production operations must configure the PostgreSQL provider's managed backups or point-in-time recovery, retention, encryption, and access controls separately. Keep recovery credentials outside the application and restrict them to the operators who perform restores. Record the selected recovery point and backup provenance in the incident record. Follow [the migration safety and backup runbook](migration-safety.md) for read-only migration inspection, protected logical backup examples, integrity checks, and isolated restore steps.

Restore only into an isolated database first. The application no longer runs migrations at startup; inspect and explicitly apply reviewed migrations to the isolated target when required, then validate schema, ownership constraints, row counts, and application-level integrity before considering any recovery action. Never use production data in staging. Do not point the application at a recovered database until the restore has passed those checks. This runbook does not claim that provider backup settings or a restore have been exercised.

## R2 media recovery

Configure an independent retention or backup strategy for R2 objects and its metadata through the Cloudflare account's supported controls. Keep an inventory containing object key, owning user, expected size, content type, and checksum where available. Preserve objects while any retained database backup can still reference them; database and object recovery points must be treated as a coupled set.

Restore media into a dedicated recovery location or otherwise ensure restored keys cannot overwrite live objects. Reconcile the restored inventory against the restored database metadata, then verify object size and checksum before allowing downloads. Missing, extra, or mismatched objects require operator review; do not use bulk deletion as an automatic reconciliation step.

## Recovery validation

Perform periodic restore drills in isolated resources using synthetic or approved sanitized data. Verify database migrations and constraints, user ownership isolation, media availability and checksums, and the application's normal read paths. Record the tested backup identifiers, recovery point, discrepancies, and elapsed recovery time. Retain the original recovery copies until the drill and any required rollback are complete.

No live PostgreSQL restore, R2 backup, or cloud recovery drill was performed as part of this code audit. Configure provider-specific retention and credentials before treating this runbook as an operationally validated procedure.
