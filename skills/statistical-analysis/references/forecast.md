# Time series and backtesting

Normalize timestamps and frequency. Distinguish absent periods from observed zero. Report incomplete last periods, interventions and calendar effects. Start with a seasonal naive benchmark. Compare models using expanding-window backtests with a fixed horizon, fitting each transform on past observations only.

Report MAE and interval coverage by horizon, avoid MAPE for zero actuals. Check residual autocorrelation, stability and structural breaks. Save forecast bounds and dates separately from actuals. Insufficient cycles preclude a seasonal claim.
