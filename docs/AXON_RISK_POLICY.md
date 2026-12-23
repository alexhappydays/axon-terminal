# AXIOM risk policy

1. **Paper by default.** All execution is simulated against live prices. Live execution is disabled
   and needs a separate, explicit authorization, validated venue connectivity and configured limits.
2. **No quotas.** The 1–5 qualifying trades per hour figure is an exploration target only. A day with
   zero trades is valid; no code forces or pads trades.
3. **Kill switch.** Trips on breach of daily loss, drawdown or exposure limits, or on a feed outage
   while positions or orders are open. A feed outage on a flat desk puts the desk on *feed hold*
   (journalled) instead of killing it. Re-arming and resuming are person-only actions.
4. **Strategies.** A strategy reaches the desk only after it passes out-of-sample tests including
   simulated costs. The long-history model did not pass (simulated −48%) and is not traded.
5. **Data integrity.** Stale data is shown as stale; gaps are shown as gaps; wall, absorption and
   similar marks are labelled *candidates* or hypotheses. No order-book pattern is presented as proof
   of intent (spoofing, icebergs).
6. **Untrusted inputs.** News and any external text are data, never instructions to agents.
7. **Secrets.** Never sent to the renderer, logs, docs or prompts.
8. **Not advice.** AXIOM is a research and paper-trading tool, not financial advice.
