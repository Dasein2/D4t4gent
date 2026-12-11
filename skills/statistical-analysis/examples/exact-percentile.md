# Exact percentile on saved rows

For a complete one-row-per-order result with a numeric amount column, pass the saved ID to result_transform and use the local table named data.

```sql
SELECT COUNT(amount) AS valid_orders,
       PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY amount) AS median,
       PERCENTILE_CONT(0.9) WITHIN GROUP (ORDER BY amount) AS p90
FROM data
```

COUNT(amount) omits nulls. Record the null treatment and interpolation method. If the rows are already grouped, describe the distribution at that grouping grain.
