import JSZip from 'jszip';

// Synthetic OOXML only: no user documents, remote assets or personal data.
// Keep exact Unicode code points; NFC/NFD equivalence is not byte equality.
const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const image = (id: number) => `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="${id}" name="Synthetic image ${id}" descr="Synthetic image ${id}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="Synthetic image ${id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImage"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
const table = `<w:tbl><w:tblPr><w:tblW w="6000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w="3000"/><w:gridCol w="3000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>${paragraph('Merged heading')}</w:tc></w:tr><w:tr><w:tc>${paragraph('Left cell')}</w:tc><w:tc>${paragraph('Right cell')}</w:tc></w:tr></w:tbl>`;

export const DOCX_CORPUS = [
  { name: 'unicode-headings-link', body: '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Tiêu đề tiếng Việt</w:t></w:r></w:p>' + paragraph('Tiếng Việt NFC — Tiếng Việt NFD') + '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold contract</w:t></w:r></w:p><w:p><w:hyperlink r:id="rIdLink"><w:r><w:t>External reference</w:t></w:r></w:hyperlink></w:p>', texts: ['Tiêu đề tiếng Việt', 'Tiếng Việt NFC — Tiếng Việt NFD', 'Bold contract', 'External reference'], images: 0, tables: 0, merged: false, linked: true },
  { name: 'empty', body: '<w:p/>', texts: [], images: 0, tables: 0, merged: false, linked: false },
  { name: 'image-only', body: image(1), texts: [], images: 1, tables: 0, merged: false, linked: false },
  { name: 'merged-table-two-images', body: image(1) + paragraph('Between similar images') + table + image(2), texts: ['Between similar images', 'Merged heading', 'Left cell', 'Right cell'], images: 2, tables: 1, merged: true, linked: false },
  { name: 'moderate-150-paragraphs', body: Array.from({ length: 150 }, (_, index) => paragraph(`Paragraph ${index + 1} — kiểm tra cấu trúc`)).join(''), texts: ['Paragraph 1 — kiểm tra cấu trúc', 'Paragraph 150 — kiểm tra cấu trúc'], images: 0, tables: 0, merged: false, linked: false },
  {
    name: 'landscape-with-header-footer-and-footnote',
    body: '<w:p><w:r><w:t>Landscape report body</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>',
    texts: ['Landscape report body'],
    images: 0,
    tables: 0,
    merged: false,
    linked: false,
    supplementaryParts: true,
  },
] as const;

export async function createCorpusDocx(body: string, supplementaryParts = false): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>');
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdDocument" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`);
  zip.file('word/styles.xml', '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style></w:styles>');
  zip.file('word/_rels/document.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/synthetic.png"/><Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/reference?q=contract" TargetMode="External"/></Relationships>');
  // A fixed 1x1 PNG, enlarged by DrawingML; both positions deliberately use
  // the same asset so identity cannot be inferred just from image contents.
  zip.file('word/media/synthetic.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=', 'base64'));
  if (supplementaryParts) {
    const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const supplements = [
      { type: 'header', file: 'header1.xml', xml: `<w:hdr xmlns:w="${ns}">${paragraph('Quarterly report header')}</w:hdr>` },
      { type: 'footer', file: 'footer1.xml', xml: `<w:ftr xmlns:w="${ns}">${paragraph('Quarterly report footer')}</w:ftr>` },
      {
        type: 'footnotes',
        file: 'footnotes.xml',
        xml: `<w:footnotes xmlns:w="${ns}">`
          + '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>'
          + '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
          + '<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> Reviewed source footnote</w:t></w:r></w:p></w:footnote>'
          + '</w:footnotes>',
      },
    ];
    const types = await zip.file('[Content_Types].xml')!.async('string');
    const relationships = await zip.file('word/_rels/document.xml.rels')!.async('string');
    for (const part of supplements) zip.file(`word/${part.file}`, part.xml);
    zip.file('[Content_Types].xml', types.replace('</Types>', supplements.map(({ type, file }) =>
      `<Override PartName="/word/${file}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join('') + '</Types>'));
    zip.file('word/_rels/document.xml.rels', relationships.replace('</Relationships>', supplements.map(({ type, file }) =>
      `<Relationship Id="rId_${type}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${file}"/>`).join('') + '</Relationships>'));
    const document = await zip.file('word/document.xml')!.async('string');
    zip.file('word/document.xml', document.replace(
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>',
      '<w:sectPr><w:headerReference w:type="default" r:id="rId_header"/><w:footerReference w:type="default" r:id="rId_footer"/><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>',
    ));
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}
