import assert from "node:assert/strict";
import { it } from "node:test";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js/index-native.js";
import { parseUploadTable } from "../src/analysis/upload-table.js";
import { AppError } from "../src/errors.js";

const parseCSV = (text: string) => parseUploadTable("样本.CSV", Buffer.from(text));
const invalid = (promise: Promise<unknown>, message?: RegExp) => assert.rejects(promise, (e: unknown) =>
  e instanceof AppError && e.code === "INVALID_INPUT" && (!message || message.test(e.message)));

it("keeps quoted CSV text, decimals, large IDs and empty values distinct", async () => {
  const csv = "\ufeff商品,价格,ID,备注\r\n" +
    '"西瓜,葡萄",123456789123456789.0000123,0001,"首行\r\n第二行 ""双引号"""\r\n' +
    "桃子,\"\",9007199254740993,\r\n" +
    "梨,0,003,=1+2";
  const { sheets } = await parseCSV(csv);
  assert.deepEqual(sheets, [{
    name: "CSV", columns: ["商品", "价格", "ID", "备注"], rows: [
      ["西瓜,葡萄", "123456789123456789.0000123", "0001", '首行\r\n第二行 "双引号"'],
      ["桃子", "", "9007199254740993", null],
      ["梨", "0", "003", "=1+2"],
    ],
  }]);
});

it("accepts Chinese CSV in UTF-16 with BOM or GB18030", async () => {
  for (const bytes of [Buffer.from("\uFEFF中文,ID\n1,2", "utf16le"), Buffer.from("d6d0cec42c49440a312c32", "hex")]) {
    const { sheets } = await parseUploadTable("示例.csv", bytes);
    assert.deepEqual(sheets[0]?.columns, ["中文", "ID"]);
    assert.deepEqual(sheets[0]?.rows, [["1", "2"]]);
  }
});

it("rejects empty or ambiguous headers, malformed CSV, binary files and oversized inputs", async () => {
  await invalid(parseUploadTable("旧格式.xls", Buffer.from("a\n1")), /XLSX/);
  await invalid(parseUploadTable("大文件.xlsx", Buffer.alloc(8 * 1024 * 1024 + 1)), /8 MiB/);
  for (const text of ["", "a,b\n", "a,A\n1,2", ",\n1,2\n3,4", "a,,b\n1,2,3", "a,b\n1", "a\n\"1\"2\n", "a\n\"x",
    "a,b\nx,\0", "名".repeat(22) + "\n1", "a\n" + "x".repeat(32768), "a\n" + "1\n".repeat(50_001)]) {
    await invalid(parseCSV(text));
  }
});

const ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const worksheet = (content: string) => '<worksheet><sheetData>' + content + '</sheetData></worksheet>';
const header = '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>金额</t></is></c><c r="C1" t="s"><v>1</v></c></row>';
const base = {
  "[Content_Types].xml": "<Types/>",
  "xl/workbook.xml": '<workbook><sheets><sheet name="销售" r:id="rId2"/><sheet name="明细" r:id="rId1"/><sheet name="隐藏" state="hidden" r:id="rId3"/></sheets></workbook>',
  "xl/_rels/workbook.xml.rels": '<Relationships>' +
    '<Relationship Id="rId1" Type="' + ns + '/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="' + ns + '/worksheet" Target="/xl/worksheets/sheet2.xml"/>' +
    '<Relationship Id="rId3" Type="' + ns + '/worksheet" Target="worksheets/sheet3.xml"/></Relationships>',
  "xl/styles.xml": '<styleSheet><numFmts><numFmt numFmtId="170" formatCode="yyyy-mm-dd"/></numFmts>' +
    '<cellXfs><xf numFmtId="0"/><xf numFmtId="170"/></cellXfs></styleSheet>',
  "xl/sharedStrings.xml": '<sst><si><r><t>订</t></r><r><t>单</t></r></si><si><t>日期</t></si><si><t>商品 &amp; 价格</t></si></sst>',
  "xl/worksheets/sheet1.xml": worksheet(header + '<row r="2"><c t="s"><v>2</v></c><c><v>0.00</v></c></row>'),
  "xl/worksheets/sheet2.xml": worksheet(header + '<row r="2"><c r="A2"><v>9007199254740995</v></c><c r="B2"><v>123.4500</v></c><c r="C2" s="1"><v>45292.5</v></c></row>' +
    '<row r="5"><c r="A5" t="b"><v>0</v></c><c r="C5" s="1"><v>45292</v></c></row>'),
  "xl/worksheets/sheet3.xml": worksheet(header + '<row r="2"><c t="inlineStr"><is><t>私密数据</t></is></c></row>'),
};

async function excel(overrides: Record<string, string> = {}) {
  const archive = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  for (const [key, value] of Object.entries({ ...base, ...overrides })) await archive.add(key, new TextReader(value));
  return parseUploadTable("多表.XLSX", Buffer.from(await archive.close()));
}

it("uses workbook order, visible sheets, rich strings, sparse cells and date styles without rounding amounts", async () => {
  const { sheets } = await excel();
  assert.deepEqual(sheets, [
    { name: "销售", columns: ["订单", "金额", "日期"], rows: [
      ["9007199254740995", "123.4500", "2024-01-01T12:00:00"], [false, null, "2024-01-01"],
    ] },
    { name: "明细", columns: ["订单", "金额", "日期"], rows: [["商品 & 价格", "0.00", null]] },
  ]);
});

it("handles the alternative Excel epoch, date-style indexes and Excel's invalid leap day", async () => {
  const dated = (serial: string) => worksheet(header + '<row><c r="C2" s="1"><v>' + serial + "</v></c></row>");
  const { sheets } = await excel({
    "xl/workbook.xml": base["xl/workbook.xml"].replace("<sheets>", '<workbookPr date1904="1"/><sheets>'),
    "xl/worksheets/sheet1.xml": dated("0"),
  });
  assert.equal(sheets[1]?.rows[0]?.[2], "1904-01-01");
  await invalid(excel({ "xl/worksheets/sheet1.xml": dated("60") }), /日期/);
});

it("refuses Excel formulas, links, macros, DTD, broken indexes and excessive column offsets without leaking cell contents", async () => {
  await invalid(parseUploadTable("表.xlsx", Buffer.from("name,amount\na,b\n")));
  await invalid(excel({ "xl/workbook.xml": '<!DOCTYPE workbook><workbook/>' }), /DTD/);
  await invalid(excel({ "xl/worksheets/_rels/sheet1.xml.rels": '<Relationships><Relationship TargetMode="External" Target="https://example.invalid"/></Relationships>' }), /外部链接/);
  await invalid(excel({ "xl/vbaProject.bin": "ignored" }), /宏/);
  await invalid(excel({ "xl/worksheets/sheet1.xml": worksheet(header + '<row><c><f>1+2</f><v>3</v></c></row>') }), /公式/);
  for (const cell of ['<c t="s"><v>999</v></c>', '<c r="A1"/>', '<c r="XFD2"><v>1</v></c>', '<c t="e"><v>secret</v></c>',
    '<c><v>100</v><v>200</v></c>']) {
    await invalid(excel({ "xl/worksheets/sheet1.xml": worksheet(header + "<row>" + cell + "</row>") }), /^(?!.*secret)/);
  }
});

it("bounds expanded worksheet rows even when a small XLSX reuses shared strings", async () => {
  const shared = base["xl/sharedStrings.xml"].replace("商品 &amp; 价格", "字".repeat(32_000));
  const rows = '<row><c t="s"><v>2</v></c></row>'.repeat(100);
  await invalid(excel({ "xl/sharedStrings.xml": shared, "xl/worksheets/sheet1.xml": worksheet(header + rows) }), /8 MiB/);
});
