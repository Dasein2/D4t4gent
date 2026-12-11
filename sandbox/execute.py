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
            scope = {"workspace": workspace, "__name__": "__analysis__"}
            exec(compile(job["code"], "<analysis>", "exec"), scope)
    except (OutputLimit, MemoryError) as error:
        status = "resource_limit"
        stderr.write(str(error))
    except BaseException as error:
        status = "failed"
        stderr.write(f"{type(error).__name__}: {error}")
    outputs = list(workspace._outputs.values()) if status == "succeeded" else []
    return {"status": status, "stdout": stdout.content(), "stderr": stderr.content(), "outputs": outputs}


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
