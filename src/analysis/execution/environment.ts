import { z } from "zod";

// Match the reviewed CPython 3.12 lock, not a version string emitted by user code.
export const SCIENCE_LOCK = "90aa02082a4356ebc999048996c6ba558457694d417bfc95ad847cc85cabd93c";
export const SCIENCE_PACKAGES = {
  duckdb: "1.4.3", joblib: "1.5.3", numpy: "2.3.5", packaging: "26.0", pandas: "2.3.3", patsy: "1.0.2",
  polars: "1.35.2", "polars-runtime-32": "1.35.2", pyarrow: "22.0.0", "python-dateutil": "2.9.0.post0",
  pytz: "2025.2", "scikit-learn": "1.8.0", scipy: "1.16.3", six: "1.17.0", statsmodels: "0.14.6",
  threadpoolctl: "3.6.0", tzdata: "2025.3",
};
export const ScienceEnvironment = z.strictObject({
  sdk: z.literal("2"), seed: z.literal(42), lock_sha256: z.literal(SCIENCE_LOCK),
  python: z.string().regex(/^3[.]12[.]\d+$/),
  packages: z.record(z.string().regex(/^[a-z0-9-]{1,48}$/), z.string().max(40)).refine(packages =>
    Object.keys(packages).length === Object.keys(SCIENCE_PACKAGES).length &&
    Object.entries(SCIENCE_PACKAGES).every(([name, version]) => packages[name] === version)),
});
export type ScienceEnvironment = z.infer<typeof ScienceEnvironment>;
