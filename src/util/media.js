const { execFile } = require('child_process');
const path = require('path');

const MIME = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };

function mimeFor(file) {
  return MIME[path.extname(file).toLowerCase()] || 'video/mp4';
}

/** Probe width/height/duration with ffprobe if it is installed; resolves null otherwise. */
function probe(file) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
      'stream=width,height:stream_side_data=rotation:format=duration', '-of', 'json', file],
    { timeout: 20000 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const j = JSON.parse(stdout);
        const s = (j.streams || [])[0] || {};
        let { width, height } = s;
        const rot = Math.abs(Number((s.side_data_list || []).find((d) => d.rotation != null)?.rotation || 0));
        if (rot === 90 || rot === 270) [width, height] = [height, width];
        resolve({ width, height, duration: Number(j.format?.duration) || null });
      } catch {
        resolve(null);
      }
    });
  });
}

module.exports = { mimeFor, probe };
