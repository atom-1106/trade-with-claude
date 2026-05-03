-- Triage UI: free-text reason for wontfix decisions.
ALTER TABLE monitor_findings
  ADD COLUMN IF NOT EXISTS wontfix_reason TEXT;
