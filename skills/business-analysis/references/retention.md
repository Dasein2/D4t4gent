# Cohort retention and funnel

Define the eligible base, first qualifying event and timezone before grouping. Deduplicate by user and cohort, not events. Day 1 means the next local calendar day, not the next 24 hours. For day 7 and month 1 use the matching calendar offset. Exclude cohorts without a complete observation window from the denominator and label pending cohorts.

For funnels order required steps per user within the chosen window. Use the earliest valid next event after each previous step. Count each entrant once. Return entrants, valid next steps, losses, per-step rates and cumulative rates. Null for an empty denominator. A later event without a valid predecessor cannot count. Verify counts never increase.
