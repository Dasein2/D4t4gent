# Join coverage

Check key uniqueness at the grain used by the join and report unmatched records by side when relevant. If the right side contains several rows per entity, pre-aggregate to the intended key or change the calculation grain. Compare match rate and additive measure totals on the base grain before sharing the joined result.
