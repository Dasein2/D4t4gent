# RFM segmentation

Freeze an as-of timestamp and trailing window. Compute days since latest paid order, distinct order count and net amount per user after refunds. Include eligible inactive users explicitly; document missing recency. Use stable monetary units, report ties, cutoffs and segment sizes.

For clustering standardize skewed features on training data only. Compare seeds, holdout stability and silhouette; do not infer sensitive attributes or reveal small identifiable groups. Compare contributions against the same eligible base.
