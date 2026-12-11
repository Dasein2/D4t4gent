---
name: statistical-analysis
description: Pick and validate statistical methods for saved data or bounded source results.
---

# Statistical analysis

- Establish the row grain, population, coverage, aggregation, and missingness. A distribution of daily averages describes days. For categorical data, give counts and a defined denominator.
- Start with valid count and missingness. For quantitative data consider median, spread, and question-specific percentiles. Bounded summary medians and candidate frequencies are approximate; compute exact requested percentiles or rankings over applicable saved rows.
- For comparisons, choose the estimand and unit of independence before selecting a test. Describe pairing, repeated observations, group sizes, assumptions and effect size. Use confidence intervals where supported.
- Check data leakage, missingness, non-finite values and model diagnostics before interpreting fitted coefficients or prediction error. Keep seeds, method settings, and input versions for repeatability.
- Save the statistical estimates with their units and state key limitations. Use the project's review and exact cell references for reported values.
