# Science SDK 2: saved inputs only

Use these patterns only if execute_code advertises Science SDK. A simple lookup or a single SQL aggregation does not require Python. Confirm the scope and ensure both inputs are complete. Read workspace.describe(alias) before assuming columns, units, dates or grain. Never use a source connection from Python.

## Two inputs and a typed attachment

```python
from decimal import Decimal, ROUND_HALF_UP
a = workspace.frame('sales')  # pandas, object columns preserve Decimal and nullable integers
b = workspace.frame('targets')
assert a.region.notna().all() and b.region.notna().all()
assert set(a.region) == set(b.region)
x = a.merge(b, on='region', validate='one_to_one')
x['rate'] = [None if total is None or target in (None, 0) else
             (total / target).quantize(Decimal('0.0001'), rounding=ROUND_HALF_UP)
             for total, target in zip(x.total, x.target)]
workspace.save_frame('joined', x[['region','total','target','rate']],
    schema=[('region','text'),('total','decimal'),('target','decimal'),('rate','decimal')])
workspace.export('joined', 'csv')  # or json, only for a requested download
```

Do not silently drop unmatched keys. If keys repeat, determine the correct aggregation or report the coverage gap. For Polars use workspace.frame('sales', engine='polars'); decimal columns are Python objects. Arrow or DuckDB may be used in memory. Validate casts; keep the original exact money columns. Replace missing values explicitly, not infinities. save_frame requires matching column order; reset an index explicitly if needed.

## Inference and regression

Choose methods based on sampling, pairing and assumptions. For independent numeric observations, Welch's t-test is available as scipy.stats.ttest_ind(a, b, equal_var=False). Save the difference, its confidence interval, group counts, and p-value. Avoid multiple-testing claims without correction.

```python
import numpy as np
import statsmodels.api as sm
raw = workspace.frame('sample')[['exposure','outcome']]
sample = raw.dropna().astype(float)  # explicitly approximate statistical inputs
assert np.isfinite(sample.to_numpy()).all()
X = sm.add_constant(sample[['exposure']], has_constant='add')
assert len(sample) > X.shape[1] and np.linalg.matrix_rank(X) == X.shape[1]
fit = sm.OLS(sample.outcome, X).fit(cov_type='HC3')
lo, hi = fit.conf_int().loc['exposure']
workspace.save('fit', [[len(sample), len(raw)-len(sample), float(fit.params.exposure), float(lo), float(hi)]],
    schema=[('n','integer'),('excluded','integer'),('slope','float'),('lower95','float'),('upper95','float')])
```

Check residuals and leverage. For prediction split by time or entity before fitting, keep a holdout, set random_state=42 for scikit-learn estimators and use numpy.random.default_rng(42). Save test errors against a baseline. Do not turn predictive associations into causal claims. Read exact values with result_read and review/cite each reported result, never stdout or an attachment.
