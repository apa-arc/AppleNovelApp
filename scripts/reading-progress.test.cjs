const test = require("node:test");
const assert = require("node:assert/strict");
const { splitReadingText, getReadingParagraphIndex, getReadingScrollOffset, getMatchingReadingParagraphIndex } = require("../.test-build/reading-progress.js");

test("reading text is split into clean paragraphs", () => {
  assert.deepEqual(splitReadingText("  第一段  \n\n\n 第二段\n\n"), ["第一段", "第二段"]);
});

test("scroll position maps to a bounded paragraph index", () => {
  assert.equal(getReadingParagraphIndex(0, 900, 10), 0);
  assert.equal(getReadingParagraphIndex(450, 900, 10), 5);
  assert.equal(getReadingParagraphIndex(2000, 900, 10), 9);
  assert.equal(getReadingParagraphIndex(-10, 900, 10), 0);
});

test("saved paragraph index restores an approximate scroll offset", () => {
  assert.equal(getReadingScrollOffset(0, 10, 900), 0);
  assert.equal(getReadingScrollOffset(9, 10, 900), 900);
  assert.equal(getReadingScrollOffset(5, 10, 900), 500);
  assert.equal(getReadingScrollOffset(99, 1, 900), 0);
});

test("single paragraph and empty scroll ranges are safe", () => {
  assert.equal(getReadingParagraphIndex(100, 0, 1), 0);
  assert.equal(getReadingScrollOffset(8, 1, 0), 0);
});


test("source switching keeps the paragraph when the same text exists in the new source", () => {
  const previous = "第一段内容。\\n\\n第二段作为当前位置。\\n\\n第三段内容。";
  const next = "新来源的前言。\\n\\n第一段内容。\\n\\n第二段作为当前位置。\\n\\n第三段内容。";
  assert.equal(getMatchingReadingParagraphIndex(previous, 1, next), 2);
});

test("source switching falls back to the relative position when the paragraph changed", () => {
  const previous = "旧段一。\\n\\n旧段二。\\n\\n旧段三。";
  const next = "新段一。\\n\\n新段二。\\n\\n新段三。\\n\\n新段四。";
  assert.equal(getMatchingReadingParagraphIndex(previous, 1, next), 2);
});

test("source switching preserves the stored paragraph index without old chapter text", () => {
  assert.equal(getMatchingReadingParagraphIndex("", 2, "新段一。\\n\\n新段二。\\n\\n新段三。\\n\\n新段四。"), 2);
});
