import contextlib
import datetime
import decimal
import io
import json
import math
import re
import sys

MAX_LOG_BYTES = 4096
MAX_OUTPUT_BYTES = 8 * 1024 * 1024
MAX_ROWS = 100_000
ALIAS = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,31}\Z")
TYPES = {"text", "boolean", "integer", "decimal", "float", "date", "datetime", "timestamp"}


class OutputLimit(Exception):
    pass


class BoundedLog(io.TextIOBase):
    def __init__(self):
        self._buffer = bytearray()

    def write(self, text):
        remaining = MAX_LOG_BYTES - len(self._buffer)
        if remaining:
            self._buffer.extend(text[:remaining].encode("utf-8", "replace")[:remaining])
        return len(text)

    def content(self):
        return self._buffer.decode("utf-8", "ignore")


def decode_cell(cell, kind):
    if cell is None:
        return None
    if kind == "integer":
        return int(cell)
    if kind == "decimal":
        return decimal.Decimal(cell)
    if kind == "date":
        return datetime.date.fromisoformat(cell)
    if kind in ("datetime", "timestamp"):
        return datetime.datetime.fromisoformat(cell)
    return cell


def encode_cell(cell, kind):
    if cell is None:
        return None
    if kind == "text" and isinstance(cell, str):
        return cell
    if kind == "boolean" and type(cell) is bool:
        return cell
    if kind == "integer" and type(cell) is int:
        return str(cell)
    if kind == "decimal" and type(cell) in (decimal.Decimal, int, str):
        value = decimal.Decimal(cell)
        if value.is_finite():
            return str(value)
    if kind == "float" and type(cell) in (int, float) and math.isfinite(cell):
        return cell
    if kind == "date" and type(cell) is datetime.date:
        return cell.isoformat()
    if kind in ("datetime", "timestamp") and isinstance(cell, datetime.datetime):
        if (cell.utcoffset() is not None) == (kind == "timestamp"):
            return cell.isoformat()
    raise ValueError(f"Invalid value for {kind}")


class Workspace:
    def __init__(self, inputs):
        self._inputs = {item["alias"]: item for item in inputs}
        self._outputs = {}
        self._exports = []
        self._bytes = 0
        self._rows = 0

    def describe(self, alias):
        item = self._inputs[alias]
        return {
            "result_id": item["result_id"],
            "version": item["version"],
            "columns": [column.copy() for column in item["columns"]],
            "row_count": len(item["rows"]),
            "completeness": "complete",
            "parents": item["parents"].copy(),
            "synthetic": item["synthetic"],
        }

    def load(self, alias):
        item = self._inputs[alias]
        columns = item["columns"]
        return [
            {column["name"]: decode_cell(value, column["type"]) for column, value in zip(columns, row, strict=True)}
            for row in item["rows"]
        ]

    def environment(self):
        # Trusted only in the runner's own fixed health probe, never in a model job.
        import hashlib
        import importlib.metadata
        from pathlib import Path
        lock = Path(__file__).with_name("requirements.lock").read_text(encoding="utf-8")
        packages = {}
        for name, version in re.findall(r"^([a-z0-9-]+)==([^\s]+)", lock, re.MULTILINE):
            installed = importlib.metadata.version(name)
            if version != installed:
                raise RuntimeError("Package version mismatch: " + name)
            packages[name] = installed
        return {"python": sys.version.split()[0], "packages": packages, "sdk": "2",
                "lock_sha256": hashlib.sha256(lock.encode()).hexdigest(), "seed": 42}

    def frame(self, alias, *, engine="pandas"):
        """Keep nullable integers, currency and dates exact, including empty frames."""
        item = self._inputs[alias]
        data = {col["name"]: [decode_cell(row[i], col["type"]) for row in item["rows"]]
                for i, col in enumerate(item["columns"])}
        if engine == "pandas":
            import pandas as pd
            # Do not infer float64 from a Python int column containing None.
            return pd.DataFrame(data, dtype=object)
        if engine == "polars":
            import polars as pl
            types = {"integer": pl.Int128, "float": pl.Float64, "boolean": pl.Boolean,
                     "text": pl.String, "date": pl.Date, "datetime": pl.Datetime("us"),
                     "timestamp": pl.Datetime("us", "UTC"), "decimal": pl.Object}
            return pl.DataFrame(data, schema={c["name"]: types[c["type"]] for c in item["columns"]}, strict=True)
        raise ValueError("Choose pandas or polars")

    def save_frame(self, alias, frame, *, schema):
        """Require explicit output types; no implicit index or lossy casts."""
        if list(frame.columns) != [name for name, _ in schema]:
            raise ValueError("Frame columns must match schema names and order")
        if type(frame).__module__.startswith("polars."):
            import polars as pl
            if any(isinstance(t, pl.Datetime) and t.time_unit == "ns" for t in frame.dtypes):
                raise ValueError("Convert nanosecond timestamps to microseconds explicitly")
            rows = frame.iter_rows()
        else:
            import pandas as pd
            import numpy as np

            def scalar(value):
                if value is pd.NA or value is pd.NaT:
                    return None
                if isinstance(value, pd.Timestamp):
                    if value.nanosecond:
                        raise ValueError("Nanoseconds cannot be stored without rounding")
                    return value.to_pydatetime()
                return value.item() if isinstance(value, np.generic) else value

            rows = ([scalar(v) for v in row] for row in frame.itertuples(index=False, name=None))
        self.save(alias, rows, schema=schema)

    def export(self, alias, format="csv"):
        """Request a server-encoded attachment for an already saved output, not a path."""
        item = {"alias": alias, "format": format}
        if alias not in self._outputs or format not in ("csv", "json") or item in self._exports:
            raise ValueError("Choose a saved output and a unique csv or json format")
        if len(self._exports) >= 4:
            raise OutputLimit("At most four exports per execution")
        self._exports.append(item)

    def save(self, alias, rows, *, schema):
        """Save iterable rows using a required sequence of (name, type) pairs."""
        if not isinstance(alias, str) or not ALIAS.fullmatch(alias) or alias in self._outputs:
            raise ValueError("Provide a unique output alias")
        if len(self._outputs) >= 8 or not 1 <= len(schema) <= 100:
            raise OutputLimit("Too many output datasets or columns")
        columns = [{"name": name, "type": kind} for name, kind in schema]
        names = [item["name"] for item in columns]
        if any(not isinstance(name, str) or not 1 <= len(name) <= 128 or "\x00" in name for name in names):
            raise ValueError("Provide the name of each output column")
        if len(set(names)) != len(names) or any(column["type"] not in TYPES for column in columns):
            raise ValueError("Provide unique names and supported output types")
        encoded = []
        encoded_bytes = len(encode(columns))
        for row in rows:
            if len(row) != len(columns) or (isinstance(row, dict) and set(row) != set(names)):
                raise ValueError("Output row does not match the schema")
            cells = [row[name] for name in names] if isinstance(row, dict) else row
            data = [encode_cell(value, column["type"]) for value, column in zip(cells, columns, strict=True)]
            if any(isinstance(cell, str) and len(cell) > 16_000 for cell in data):
                raise OutputLimit("An output cell exceeds its size limit")
            encoded_bytes += len(encode(data)) + 1
            if self._bytes + encoded_bytes > MAX_OUTPUT_BYTES - 32_768 or self._rows + len(encoded) >= MAX_ROWS:
                raise OutputLimit("Output exceeds its row or byte limit")
            encoded.append(data)
        self._rows += len(encoded)
        self._bytes += encoded_bytes
        self._outputs[alias] = {"alias": alias, "columns": columns, "rows": encoded}


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


def run(job):
    workspace = Workspace(job["inputs"])
    stdout, stderr = BoundedLog(), BoundedLog()
    status = "succeeded"
    try:
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            import random
            random.seed(42)
            decimal.getcontext().prec = 50
            scope = {"workspace": workspace, "__name__": "__analysis__"}
            exec(compile(job["code"], "<analysis>", "exec"), scope)
    except (OutputLimit, MemoryError) as error:
        status = "resource_limit"
        stderr.write(str(error))
    except BaseException as error:
        status = "failed"
        stderr.write(f"{type(error).__name__}: {error}")
    outputs = list(workspace._outputs.values()) if status == "succeeded" else []
    reply = {"status": status, "stdout": stdout.content(), "stderr": stderr.content(), "outputs": outputs}
    if status == "succeeded" and workspace._exports:
        reply["exports"] = workspace._exports
    return reply


if __name__ == "__main__":
    try:
        response = encode(run(json.load(sys.stdin)))
        if len(response) > MAX_OUTPUT_BYTES:
            raise OutputLimit()
    except OutputLimit:
        response = encode({"status": "resource_limit", "stdout": "", "stderr": "", "outputs": []})
    except BaseException:
        response = encode({"status": "failed", "stdout": "", "stderr": "", "outputs": []})
    sys.stdout.buffer.write(response)
