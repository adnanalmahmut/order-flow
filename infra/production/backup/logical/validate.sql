BEGIN READ ONLY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM drizzle.__drizzle_migrations) THEN
    RAISE EXCEPTION 'Migration journal is empty';
  END IF;

  IF EXISTS (
    SELECT FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname IN ('public', 'auth', 'drizzle') AND NOT c.convalidated
  ) OR EXISTS (
    SELECT FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'auth', 'drizzle') AND (NOT i.indisvalid OR NOT i.indisready)
  ) THEN
    RAISE EXCEPTION 'Restored constraints or indexes are invalid';
  END IF;

  IF EXISTS (
    SELECT FROM (VALUES
      ('public.inventory_reservations', 'reservation_inventory_tenant_fk'),
      ('public.inventory_reservation_events', 'reservation_event_reservation_ledger_fk'),
      ('public.order_items', 'order_item_store_order_fk'),
      ('public.payments', 'payment_checkout_fk'),
      ('public.payment_refunds', 'payment_refund_payment_fk')
    ) AS expected(table_name, constraint_name)
    WHERE NOT EXISTS (
      SELECT FROM pg_constraint c
      WHERE c.conrelid = to_regclass(expected.table_name)
        AND c.conname = expected.constraint_name AND c.contype = 'f' AND c.convalidated
    )
  ) THEN
    RAISE EXCEPTION 'Required tenant or financial foreign key is missing';
  END IF;

  IF EXISTS (
    SELECT FROM inventory_items i
    LEFT JOIN (
      SELECT product_id, organization_id, store_id, sum(reserved_quantity) AS quantity
      FROM inventory_reservations WHERE status = 'held' GROUP BY 1, 2, 3
    ) r USING (product_id, organization_id, store_id)
    WHERE i.on_hand < 0 OR i.reserved < 0 OR i.reserved > i.on_hand
      OR i.reserved <> coalesce(r.quantity, 0)
  ) THEN
    RAISE EXCEPTION 'Inventory quantities disagree with held reservations';
  END IF;

  IF EXISTS (
    SELECT FROM order_items i JOIN checkouts c ON c.id = i.checkout_id
    LEFT JOIN inventory_reservations r ON r.order_item_id = i.id
    WHERE r.id IS NULL OR r.reserved_quantity <> i.quantity
      OR (c.status = 'pending_payment' AND r.status <> 'held')
      OR (c.status = 'confirmed' AND r.status <> 'consumed')
      OR (c.status IN ('cancelled', 'expired') AND r.status <> 'released')
  ) THEN
    RAISE EXCEPTION 'Order items disagree with their reservation lifecycle';
  END IF;

  IF EXISTS (
    SELECT FROM checkouts c LEFT JOIN payments p ON p.checkout_id = c.id
    WHERE c.status = 'confirmed'
      AND (p.collection_status IS DISTINCT FROM 'captured'
        OR p.application_status IS DISTINCT FROM 'applied'
        OR p.captured_amount_minor IS DISTINCT FROM c.total_amount_minor)
  ) OR EXISTS (
    SELECT FROM payment_refunds r JOIN payments p ON p.id = r.payment_id
    WHERE r.amount_minor <> p.expected_amount_minor OR r.currency <> p.currency
  ) OR EXISTS (
    SELECT FROM payments WHERE collection_status = 'captured'
      AND captured_amount_minor IS DISTINCT FROM expected_amount_minor
  ) THEN
    RAISE EXCEPTION 'Confirmed checkout, payment or refund invariant failed';
  END IF;

  IF EXISTS (
    SELECT FROM pg_roles WHERE rolname IN (
      'orderflow_owner', 'orderflow_runtime', 'orderflow_migrator', 'orderflow_backup', 'orderflow_monitor'
    ) AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
  ) OR EXISTS (
    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'auth', 'drizzle') AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
      AND c.relowner <> 'orderflow_owner'::regrole
  ) OR NOT has_table_privilege('orderflow_runtime', 'public.checkouts', 'INSERT')
     OR NOT has_table_privilege('orderflow_backup', 'drizzle.__drizzle_migrations', 'SELECT')
     OR has_table_privilege('orderflow_backup', 'public.checkouts', 'INSERT')
  THEN
    RAISE EXCEPTION 'Recovered access grants or login hold are unsafe';
  END IF;
END $$;

COMMIT;
