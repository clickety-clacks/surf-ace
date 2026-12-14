import type { AnnotationQuery } from "./index.js";
import { JournalError } from "./records.js";

export type JournalHead = {
  epoch: string; head: string; first_retained: string;
  record_count: string; record_bytes: string; metadata_rows: string; metadata_bytes: string;
  max_journal_records: string; max_journal_and_metadata_bytes: string; max_source_metadata_rows: string;
};

type Usage = { records: bigint; recordsBytes: bigint; metadataRows: bigint; metadataBytes: bigint };
type Compactable = { sequence: string; payload_bytes: number; receipt_bytes: number };

function usageOf(head: JournalHead): Usage {
  return {
    records: BigInt(head.record_count), recordsBytes: BigInt(head.record_bytes),
    metadataRows: BigInt(head.metadata_rows), metadataBytes: BigInt(head.metadata_bytes),
  };
}

export async function saveUsage(db: AnnotationQuery, fleetId: string, usage: Usage): Promise<void> {
  await db.query(`UPDATE annotation_heads SET record_count=$2,record_bytes=$3,metadata_rows=$4,metadata_bytes=$5
    WHERE fleet_id=$1`, [fleetId, String(usage.records), String(usage.recordsBytes),
    String(usage.metadataRows), String(usage.metadataBytes)]);
}

export async function retainPrefix(
  db: AnnotationQuery, fleetId: string, head: JournalHead, incoming?: { bytes: number; sourceRows: number; sourceBytes: number },
): Promise<Usage> {
  const usage = usageOf(head);
  const rowLimit = BigInt(head.max_source_metadata_rows);
  const byteLimit = BigInt(head.max_journal_and_metadata_bytes);
  const journalLimit = BigInt(head.max_journal_records);
  const incomingRows = BigInt(incoming?.sourceRows ?? 0);
  const incomingMetadata = BigInt(incoming?.sourceBytes ?? 0);
  const incomingBytes = BigInt(incoming?.bytes ?? 0);
  const fits = () => usage.records < journalLimit && usage.metadataRows + incomingRows <= rowLimit &&
    usage.recordsBytes + usage.metadataBytes + incomingBytes + incomingMetadata <= byteLimit;

  if (incoming && fits()) return usage;
  if (incoming && usage.metadataRows + incomingRows > rowLimit) {
    throw new JournalError("annotation_ingest_capacity", { metadataRows: head.metadata_rows });
  }
  const eligible = await db.query<Compactable>(`
    WITH first_protected AS (
      SELECT min(p.sequence) AS sequence
      FROM annotation_payloads p JOIN annotation_receipts r USING(fleet_id,sequence)
      WHERE p.fleet_id=$1 AND (
        (NOT $3::boolean AND r.committed_at > clock_timestamp() - interval '30 days')
        OR NOT EXISTS (SELECT 1 FROM annotation_consumers c
          WHERE c.fleet_id=$1 AND c.retirement IS NULL AND c.ack_sequence >= p.sequence
            AND (c.initial_epoch <> $2 OR c.initial_sequence <= p.sequence))
        OR EXISTS (SELECT 1 FROM annotation_consumers c
          WHERE c.fleet_id=$1 AND c.retirement IS NULL AND coalesce(c.ack_sequence,-1) < p.sequence
            AND (c.initial_epoch <> $2 OR c.initial_sequence <= p.sequence)))
    )
    SELECT p.sequence,r.canonical_length+coalesce(octet_length(p.image),0) AS payload_bytes,r.receipt_bytes
    FROM annotation_payloads p JOIN annotation_receipts r USING(fleet_id,sequence)
    CROSS JOIN first_protected f WHERE p.fleet_id=$1 AND (f.sequence IS NULL OR p.sequence < f.sequence)
    ORDER BY p.sequence`, [fleetId, head.epoch, incoming !== undefined]);
  let retained = { ...usage };
  let firstRetained = head.first_retained;
  for (const record of eligible.rows) {
    if (usage.metadataRows + 1n + incomingRows > rowLimit) break;
    usage.records -= 1n;
    usage.recordsBytes -= BigInt(record.payload_bytes);
    usage.metadataRows += 1n;
    usage.metadataBytes += BigInt(record.receipt_bytes);
    // A small record can grow into a receipt. Only the committed prefix's net usage counts.
    if (incoming ? !fits() : usage.recordsBytes + usage.metadataBytes > byteLimit) continue;
    retained = { ...usage };
    firstRetained = String(BigInt(record.sequence) + 1n);
    if (incoming) break;
  }
  if (incoming && firstRetained === head.first_retained) {
    throw new JournalError("annotation_ingest_capacity", {
      records: head.record_count, recordBytes: head.record_bytes, metadataRows: head.metadata_rows,
      metadataBytes: head.metadata_bytes,
    });
  }
  if (firstRetained !== head.first_retained) {
    await db.query("DELETE FROM annotation_payloads WHERE fleet_id=$1 AND sequence < $2", [fleetId, firstRetained]);
    await db.query("UPDATE annotation_heads SET first_retained=$2 WHERE fleet_id=$1", [fleetId, firstRetained]);
    await saveUsage(db, fleetId, retained);
  }
  return retained;
}
