---
name: data-analysis
description: Choose the minimum evidence route for a data analysis.
---

# Data analysis

- Write the question as an observable metric, a population, a grain, and a time window. Capture user-supplied definitions and explicit exclusions.
- Inspect saved metadata when a prior result may cover the request. Compare its version, filters, grain, columns, and stored completeness before choosing it as an input.
- Fetch source data for gaps in scope or freshness. Explore with selective metadata and bounded samples. Use an exact computation over the applicable population when a saved summary is approximate.
- Choose grouped compute for additive units, local SQL for custom logic, and Python for appropriate multi-dataset or analytical work when available.
- Store the key intermediate result so later tasks can retrieve it by ID. Cite its exact cell and explain whichever limitation materially affects the conclusion.
