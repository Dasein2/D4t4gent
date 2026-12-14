import { ResultStore } from "../results/store.js";
import { localSqlInProcess } from "./results.js";
process.once("disconnect", () => process.exit(1));
process.once("message", async (input: any) => {
  process.send?.({ ready: true });
  try {
    const result = await localSqlInProcess(
      new ResultStore(input.root),
      input.meta,
      input.sql,
      input.limits,
      input.options,
    );
    process.send?.({ result });
  } catch (error: any) {
    process.send?.({
      error: {
        code: error.code,
        message: error.message,
        details: error.details,
      },
    });
  }
});
