---
name: data-validation
description: Check data and evidence for the failure modes that affect the answer.
---

# Data validation

- Find the checks that could change the conclusion, including time boundaries, duplicated keys, missing ranges, nulls, or truncation. Use known key constraints or a bounded probe where sufficient.
- Compare pre-join and post-join population sizes when joins can fan out. Track unmatched keys and many-to-many relationships explicitly.
- Reconstruct rates at the required grain from additive components. Use a null result and disclose the limitation when a required denominator is unavailable or zero.
- Distinguish freshness, observation time, and query execution time. A stored preview is an inspection aid and cannot prove coverage.
- Send exact saved cells to analysis_review for the main claims. Check that the final statement means the same thing as the saved metric and calculation.
