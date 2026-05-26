-- Backfill column drift from M9 tools-mode action="update" bug. All terminal; cosmetic sync only.
BEGIN;

-- #317 BTC/USD long entry=78213, target=78490, final patched stop=78256 (>entry = locked profit)
UPDATE setups SET stop=78256, rr=0, rr_current=0,
  payload = COALESCE(payload,'{}'::jsonb) || jsonb_build_object('stopLoss',78256,'riskRewardR',0,'slLocked',true,'backfill','m9_update_drift')
WHERE id=317;

-- #319 USD/JPY short entry=158.835, target=158.749, patched stop=158.895; reward=.086 risk=.060 rr=1.43
UPDATE setups SET stop=158.895, rr=1.43, rr_current=1.43,
  payload = COALESCE(payload,'{}'::jsonb) || jsonb_build_object('stopLoss',158.895,'riskRewardR',1.43,'backfill','m9_update_drift')
WHERE id=319;

-- #322 USD/JPY long entry=158.891, target=158.995, patched stop=158.826; reward=.104 risk=.065 rr=1.60
UPDATE setups SET stop=158.826, rr=1.60, rr_current=1.60,
  payload = COALESCE(payload,'{}'::jsonb) || jsonb_build_object('stopLoss',158.826,'riskRewardR',1.60,'backfill','m9_update_drift')
WHERE id=322;

-- #323 GBP/USD long entry=1.3305, stop=1.3299, patched target=1.3314, expiresAt; reward=.0009 risk=.0006 rr=1.50
UPDATE setups SET target=1.3314, rr=1.50, rr_current=1.50,
  payload = COALESCE(payload,'{}'::jsonb) || jsonb_build_object('takeProfit',1.3314,'riskRewardR',1.50,'expiresAt','2026-05-18T05:30:00Z','backfill','m9_update_drift')
WHERE id=323;

-- #331 GBP/USD short, cancelled, latest M9 patch was takeProfit=1.3311 but column still 1.3307. Cosmetic.
UPDATE setups SET target=1.3311,
  payload = COALESCE(payload,'{}'::jsonb) || jsonb_build_object('takeProfit',1.3311,'backfill','m9_update_drift_331')
WHERE id=331;

SELECT id, symbol, status, outcome, stop, target, rr, realized_r FROM setups WHERE id IN (317,319,322,323,331) ORDER BY id;
COMMIT;
