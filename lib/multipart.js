'use strict';

function parseMultipart(buffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!match) throw new Error('missing boundary');
  const boundaryStr = (match[1] || match[2] || '').trim();
  if (!boundaryStr) throw new Error('empty boundary');

  const boundary = Buffer.from(`--${boundaryStr}`);
  const fields = {};
  const files = [];

  let pos = buffer.indexOf(boundary);
  while (pos !== -1) {
    const after = pos + boundary.length;
    if (buffer[after] === 0x2d && buffer[after + 1] === 0x2d) break; // closing "--"

    let partStart = after;
    if (buffer[partStart] === 0x0d && buffer[partStart + 1] === 0x0a) partStart += 2;
    else if (buffer[partStart] === 0x0a) partStart += 1;

    const next = buffer.indexOf(boundary, partStart);
    if (next === -1) break;

    let partEnd = next;
    if (partEnd >= 2 && buffer[partEnd - 2] === 0x0d && buffer[partEnd - 1] === 0x0a) partEnd -= 2;
    else if (partEnd >= 1 && buffer[partEnd - 1] === 0x0a) partEnd -= 1;

    const part = buffer.subarray(partStart, partEnd);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headerText = part.subarray(0, headerEnd).toString('utf8');
      const body = part.subarray(headerEnd + 4);
      const headers = {};
      for (const line of headerText.split('\r\n')) {
        const idx = line.indexOf(':');
        if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      const disp = headers['content-disposition'] || '';
      const nameMatch = /name="([^"]*)"/i.exec(disp);
      const filenameMatch = /filename="([^"]*)"/i.exec(disp);
      const fieldName = nameMatch ? nameMatch[1] : '';
      if (filenameMatch) {
        files.push({
          field: fieldName,
          filename: filenameMatch[1],
          contentType: headers['content-type'] || 'application/octet-stream',
          data: body,
        });
      } else if (fieldName) {
        fields[fieldName] = body.toString('utf8');
      }
    }
    pos = next;
  }

  return { fields, files };
}

module.exports = { parseMultipart };
