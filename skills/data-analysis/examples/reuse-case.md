# Reuse a result

A saved result has one row per region for the previous quarter, with revenue and order count. A request for the previous quarter's global average order value can use the two additive measures: sum revenue divided by sum order count. An average of regional rates would weight each region equally. If the user asks for the current quarter or customers deduplicated across regions, obtain the necessary source scope.
