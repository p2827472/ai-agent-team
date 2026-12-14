// 첨부 파일 읽기: 그림·PDF는 그대로(base64), 글 문서는 글자만 뽑아서 세 회사 API 형식에 맞춰 넘긴다.
import { unzipSync, strFromU8 } from "./vendor/fflate.js";

export const MAX_TOTAL_BYTES = 15 * 1024 * 1024; // 모두 합쳐 15MB
const MAX_TEXT_CHARS = 150000; // 글 문서 하나에서 넘길 최대 글자 수

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const TEXT_EXT = ["txt", "md", "csv", "tsv", "json", "html", "htm", "xml", "js", "py", "css", "log"];

export const ACCEPT = [
  ".png,.jpg,.jpeg,.gif,.webp",
  ".pdf",
  ".docx,.hwpx",
  "." + TEXT_EXT.join(",."),
].join(",");

const ext = (name) => (name.split(".").pop() || "").toLowerCase();

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

function decodeXmlText(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

// 워드(docx): word/document.xml 안의 <w:t> 글자를 문단별로 모은다
function docxText(buf) {
  const zip = unzipSync(new Uint8Array(buf));
  const xml = zip["word/document.xml"];
  if (!xml) throw new Error("워드 문서 안의 본문을 찾지 못했어요.");
  const s = strFromU8(xml)
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<w:br[^>]*\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n");
  const out = s.replace(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<[^>]+>/g, (m, t) => (t !== undefined ? t : ""));
  return decodeXmlText(out).replace(/\n{3,}/g, "\n\n").trim();
}

// 한글(hwpx): Contents/section*.xml 안의 <hp:t> 글자를 문단별로 모은다
function hwpxText(buf) {
  const zip = unzipSync(new Uint8Array(buf));
  const sections = Object.keys(zip)
    .filter((k) => /^Contents\/section\d+\.xml$/i.test(k))
    .sort((a, b) => parseInt(a.match(/\d+/)[0]) - parseInt(b.match(/\d+/)[0]));
  if (!sections.length) throw new Error("한글 문서 안의 본문을 찾지 못했어요.");
  return sections
    .map((k) => {
      const s = strFromU8(zip[k]).replace(/<hp:tab[^>]*\/>/g, "\t").replace(/<hp:lineBreak[^>]*\/>/g, "\n").replace(/<\/hp:p>/g, "\n");
      return decodeXmlText(s.replace(/<hp:t(?:\s[^>]*)?>([\s\S]*?)<\/hp:t>|<[^>]+>/g, (m, t) => (t !== undefined ? t : "")));
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function clip(text) {
  if (text.length <= MAX_TEXT_CHARS) return { text, clipped: false };
  return { text: text.slice(0, MAX_TEXT_CHARS) + "\n…(너무 길어서 뒷부분은 뺐어요)", clipped: true };
}

// 파일 하나를 읽어 첨부 정보로 바꾼다. 못 읽는 파일은 이유를 담아 오류를 던진다.
export async function readAttachment(file) {
  const e = ext(file.name);
  const base = { name: file.name, size: file.size };

  if (e === "hwp") throw new Error("예전 한글(hwp) 파일은 읽지 못해요. 한글에서 'hwpx'나 'PDF'로 저장해서 올려 주세요.");
  if (["xlsx", "xls", "pptx", "ppt", "doc"].includes(e)) {
    throw new Error("이 형식은 아직 읽지 못해요. PDF로 저장해서 올려 주세요.");
  }

  const mime = IMAGE_TYPES.includes(file.type) ? file.type : e === "jpg" ? "image/jpeg" : file.type;
  if (IMAGE_TYPES.includes(mime) || ["png", "jpg", "jpeg", "gif", "webp"].includes(e)) {
    const m = IMAGE_TYPES.includes(mime) ? mime : `image/${e === "jpg" ? "jpeg" : e}`;
    return { ...base, kind: "image", mime: m, data: toBase64(await file.arrayBuffer()) };
  }
  if (e === "pdf" || file.type === "application/pdf") {
    return { ...base, kind: "pdf", mime: "application/pdf", data: toBase64(await file.arrayBuffer()) };
  }
  if (e === "docx") {
    const { text, clipped } = clip(docxText(await file.arrayBuffer()));
    if (!text) throw new Error("워드 문서에 글자가 없어요.");
    return { ...base, kind: "text", text, clipped, from: "워드" };
  }
  if (e === "hwpx") {
    const { text, clipped } = clip(hwpxText(await file.arrayBuffer()));
    if (!text) throw new Error("한글 문서에 글자가 없어요.");
    return { ...base, kind: "text", text, clipped, from: "한글" };
  }
  if (TEXT_EXT.includes(e) || (file.type || "").startsWith("text/")) {
    const { text, clipped } = clip(await file.text());
    return { ...base, kind: "text", text, clipped, from: "텍스트" };
  }
  throw new Error("이 형식은 아직 읽지 못해요. 그림, PDF, 워드(docx), 한글(hwpx), 텍스트 파일을 올려 주세요.");
}

// 글 문서는 프롬프트 뒤에 붙인다(세 회사 공통)
export function withTextFiles(prompt, files) {
  const texts = files.filter((f) => f.kind === "text");
  const others = files.filter((f) => f.kind !== "text");
  let out = prompt;
  if (others.length) out += `\n\n(함께 보낸 파일: ${others.map((f) => f.name).join(", ")})`;
  for (const f of texts) out += `\n\n[첨부 파일: ${f.name}]\n${f.text}\n[첨부 파일 끝]`;
  return out;
}

// 클로드: image / document 블록 + 글
export function claudeContent(prompt, files) {
  const blocks = [];
  for (const f of files) {
    if (f.kind === "image") blocks.push({ type: "image", source: { type: "base64", media_type: f.mime, data: f.data } });
    if (f.kind === "pdf") blocks.push({ type: "document", title: f.name, source: { type: "base64", media_type: "application/pdf", data: f.data } });
  }
  blocks.push({ type: "text", text: withTextFiles(prompt, files) });
  return blocks;
}

// 제미나이: inlineData 조각 + 글
export function geminiParts(prompt, files) {
  const parts = [];
  for (const f of files) {
    if (f.kind === "image" || f.kind === "pdf") parts.push({ inlineData: { mimeType: f.mime, data: f.data } });
  }
  parts.push({ text: withTextFiles(prompt, files) });
  return parts;
}

// GPT(Responses API): input_image / input_file + input_text
export function openaiInput(prompt, files) {
  const content = [];
  for (const f of files) {
    if (f.kind === "image") content.push({ type: "input_image", image_url: `data:${f.mime};base64,${f.data}` });
    if (f.kind === "pdf") content.push({ type: "input_file", filename: f.name, file_data: `data:application/pdf;base64,${f.data}` });
  }
  content.push({ type: "input_text", text: withTextFiles(prompt, files) });
  return [{ role: "user", content }];
}

export function sizeText(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}
