import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import axios from 'axios';
import sharp from 'sharp';
import { v2 as cloudinary } from 'cloudinary';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

cloudinary.config({
  cloud_name:  process.env.CLOUDINARY_CLOUD_NAME,
  api_key:     process.env.CLOUDINARY_API_KEY,
  api_secret:  process.env.CLOUDINARY_API_SECRET,
});

const app = express();
const PORT = process.env.PORT || 3000;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only image files are allowed'), false);
  },
});

async function mergeImages(frontBuffer, backBuffer) {
  const targetHeight = 1200;

  const [frontResized, backResized] = await Promise.all([
    sharp(frontBuffer).resize({ height: targetHeight }).jpeg({ quality: 85 }).toBuffer(),
    sharp(backBuffer).resize({ height: targetHeight }).jpeg({ quality: 85 }).toBuffer(),
  ]);

  const [fMeta, bMeta] = await Promise.all([
    sharp(frontResized).metadata(),
    sharp(backResized).metadata(),
  ]);

  const gap = 24;
  const totalWidth = fMeta.width + gap + bMeta.width;

  return sharp({
    create: {
      width: totalWidth,
      height: targetHeight,
      channels: 3,
      background: { r: 8, g: 13, b: 26 },
    },
  })
    .composite([
      { input: frontResized, left: 0, top: 0 },
      { input: backResized, left: fMeta.width + gap, top: 0 },
    ])
    .jpeg({ quality: 88 })
    .toBuffer();
}

async function uploadToCloudinary(buffer) {
  const base64  = buffer.toString('base64');
  const dataUri = `data:image/jpeg;base64,${base64}`;
  const result  = await cloudinary.uploader.upload(dataUri, { folder: 'business-cards' });
  return result.secure_url;
}

async function sendToWebhook(payload) {
  const webhookUrl = process.env.MAKE_WEBHOOK_URL;
  if (!webhookUrl) return;
  await axios.post(webhookUrl, payload, {
    headers: { 'Content-Type': 'application/json' },
    timeout: 15000,
  });
}

app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/process', upload.any(), async (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: 'No images uploaded' });
  }

  const fronts = {};
  const backs  = {};
  for (const file of req.files) {
    const match = file.fieldname.match(/^(front|back)_(\d+)$/);
    if (match) {
      const [, side, idx] = match;
      if (side === 'front') fronts[idx] = file;
      else backs[idx] = file;
    }
  }

  const indices = [...new Set([...Object.keys(fronts), ...Object.keys(backs)])]
    .sort((a, b) => +a - +b);

  if (indices.length === 0) {
    return res.status(400).json({ error: 'No valid card images found' });
  }

  const results = [];

  for (const i of indices) {
    const result = { index: +i, success: false };
    const notes        = req.body[`notes_${i}`]          || null;
    const followUpTask = req.body[`follow_up_task_${i}`]  || null;
    const followUpDate = req.body[`follow_up_date_${i}`]  || null;

    try {
      const frontFile = fronts[i];
      const backFile  = backs[i];

      if (!frontFile) throw new Error('Missing front image');

      const imageBuffer = backFile
        ? await mergeImages(frontFile.buffer, backFile.buffer)
        : await sharp(frontFile.buffer).jpeg({ quality: 88 }).toBuffer();

      const imageUrl = await uploadToCloudinary(imageBuffer);
      result.image_url = imageUrl;

      await sendToWebhook({
        created_at:     new Date().toLocaleDateString('en-US'),
        image_url:      imageUrl,
        notes:          notes,
        follow_up_task: followUpTask,
        follow_up_date: followUpDate,
      });

      result.success = true;
    } catch (err) {
      console.error(`Card ${i} failed:`, err.message);
      result.error = err.message;
    }

    results.push(result);
  }

  res.json({ results });
});

app.listen(PORT, () => {
  console.log(`Range Marketing Card Scanner running on http://localhost:${PORT}`);
});
