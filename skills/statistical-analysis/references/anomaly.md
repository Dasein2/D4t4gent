# Anomaly detection and contribution

Match weekday, season, holiday and exposure before scoring. Check completeness and revisions first. Use a trailing baseline excluding the current point. Report median, MAD and signed deviation; if MAD is zero use an explicit alternative or flag insufficient spread.

Validate with known events. For a change in an additive metric decompose into dimensions against the same baseline and reconcile the residual. For ratios compare numerators and denominators separately. Do not present a threshold crossing as a causal diagnosis.
