import express from 'express';
const router = express.Router();

router.post('/api/admin/uploads/github', async (req, res) => {
  try {
    const { filename, contentBase64, folder = 'uploads/control-escolar', message } = req.body || {};
    if (!filename || !contentBase64) {
      return res.status(400).json({ ok: false, error: 'Faltan filename o contentBase64' });
    }

    const safeName = String(filename)
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '-')
      .replace(/-+/g, '-');

    const cleanFolder = String(folder).replace(/^\/+|\/+$/g, '');
    const path = `${cleanFolder}/${Date.now()}-${safeName}`;

    const owner = process.env.GITHUB_OWNER;
    const repo = process.env.GITHUB_REPO;
    const branch = process.env.GITHUB_BRANCH || 'main';
    const token = process.env.GITHUB_TOKEN;

    const baseHeaders = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    };

    // 1. Verificar si existe para obtener sha (opcional si siempre agregas timestamp)
    let sha;
    const checkRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(branch)}`,
      { headers: baseHeaders }
    );
    if (checkRes.ok) {
      const existing = await checkRes.json();
      sha = existing.sha;
    }

    // 2. Subir archivo (espera base64 puro, sin prefijo data:image/...;base64,)
    const normalizedBase64 = String(contentBase64).replace(/^data:[^;]+;base64,/, '');
    const putRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}`,
      {
        method: 'PUT',
        headers: baseHeaders,
        body: JSON.stringify({
          message: message || `chore(media): upload ${safeName}`,
          content: normalizedBase64,
          branch,
          ...(sha ? { sha } : {}),
        }),
      }
    );

    const data = await putRes.json();
    if (!putRes.ok) {
      return res.status(putRes.status).json({ ok: false, error: data.message || 'Error en GitHub API' });
    }

    return res.json({
      ok: true,
      path: data.content.path,
      sha: data.content.sha,
      download_url: data.content.download_url,
      html_url: data.content.html_url,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Error interno' });
  }
});

export default router;
