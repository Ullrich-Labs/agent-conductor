/** Bind a label delivery review to the exact failed outbox row. */
export const sql = `
ALTER TABLE needs_owner ADD COLUMN outbox_id INTEGER REFERENCES outbox (id)
  CHECK ((outbox_id IS NOT NULL) = (kind = 'label_delivery_unclear'))
  CHECK (outbox_id IS NULL OR card_id IS NOT NULL);

CREATE UNIQUE INDEX needs_owner_outbox ON needs_owner (outbox_id) WHERE outbox_id IS NOT NULL;

-- Preserve existing open entries and give them the explicit reconciliation choices.
UPDATE needs_owner AS entry
SET kind = 'label_delivery_unclear',
    outbox_id = item.id,
    recommended_action = NULL,
    options = '["label_applied","label_not_applied"]',
    reason = printf('Confirm whether the label %s for "%s" on %s#%s took effect. Wait until the request can no longer land.',
      CASE WHEN json_extract(item.payload, '$.present') THEN 'add' ELSE 'remove' END,
      json_extract(item.payload, '$.label'), json_extract(item.payload, '$.repo'), json_extract(item.payload, '$.issue'))
FROM outbox AS item
WHERE entry.kind = 'delivery_unclear' AND entry.resolved_at IS NULL
  AND item.kind = 'label' AND item.state = 'failed' AND item.last_error = 'lookup_unclear'
  AND entry.card_id = item.card_id
  AND entry.reason = printf('Could not confirm delivery of label (outbox item %d)', item.id);
`;
