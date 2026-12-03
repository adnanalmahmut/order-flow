BEGIN READ ONLY;

SELECT 'unresolved_or_flagged_payments' AS review_area, count(*) AS records
FROM payments
WHERE review_required OR application_status = 'pending'
UNION ALL
SELECT 'open_gateway_operations', count(*)
FROM payment_gateway_operations
WHERE status IN ('pending', 'in_progress', 'uncertain', 'review_required')
UNION ALL
SELECT 'unresolved_refunds', count(*)
FROM payment_refunds WHERE status <> 'succeeded'
UNION ALL
SELECT 'unresolved_provider_events', count(*)
FROM payment_provider_events WHERE processing_status IN ('received', 'failed', 'review_required')
UNION ALL
SELECT 'open_outbox_deliveries', count(*)
FROM outbox_deliveries WHERE state IN ('pending', 'dispatching', 'dispatched', 'processing', 'dead_lettered');

COMMIT;
