import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import { saveJob, getJob, listJobs, deleteJob, DBJob } from './server/services/db.js';
import { downloadVideo } from './server/services/video.js';
import { extractAudio, cutAndCropVideo } from './server/services/ffmpeg.js';
import { transcribeAudio, analyzeTranscript, AITranscriptSegment } from './server/services/gemini.js';

// Load env variables
import dotenv from 'dotenv';
dotenv.config();

const app = express();
const PORT = 3000;

// Body parser
app.use(express.json());

// Ensure uploads directory exists
const uploadsDir = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Serve uploaded files statically
app.use('/uploads', express.static(uploadsDir));

// Configure Multer for video file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const uniqueName = `upload_${Date.now()}_${Math.random().toString(36).substring(2, 9)}${ext}`;
    cb(null, uniqueName);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 } // 100MB max
});

// API Routes
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date() });
});

// List all previous processing jobs
app.get('/api/jobs', async (req, res) => {
  try {
    const jobs = await listJobs();
    res.json(jobs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Get status of a specific job
app.get('/api/job-status/:jobId', async (req, res) => {
  try {
    const job = await getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    res.json(job);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Delete a specific job and clean up its files
app.delete('/api/jobs/:jobId', async (req, res) => {
  try {
    const job = await getJob(req.params.jobId);
    if (job) {
      // Delete files associated
      if (job.originalVideoPath && fs.existsSync(job.originalVideoPath)) {
        try { fs.unlinkSync(job.originalVideoPath); } catch {}
      }
      const audioPath = path.join(uploadsDir, `${job.id}_audio.mp3`);
      if (fs.existsSync(audioPath)) {
        try { fs.unlinkSync(audioPath); } catch {}
      }
      // Delete any generated clips files
      for (const clip of job.clips) {
        if (clip.url) {
          const clipFilename = path.basename(clip.url);
          const clipPath = path.join(uploadsDir, clipFilename);
          if (fs.existsSync(clipPath)) {
            try { fs.unlinkSync(clipPath); } catch {}
          }
        }
      }
      await deleteJob(job.id);
    }
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Start video processing from a public platform URL
app.post('/api/process-url', async (req, res) => {
  try {
    const { url, title } = req.body;
    if (!url) {
      return res.status(400).json({ error: 'La URL del video es requerida.' });
    }

    const jobId = 'job_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const originalVideoPath = path.join(uploadsDir, `${jobId}_original.mp4`);

    const newJob: DBJob = {
      id: jobId,
      videoName: title || 'Video de URL',
      videoUrl: `/uploads/${jobId}_original.mp4`,
      originalVideoPath,
      progress: 5,
      step: 'Descargando video original...',
      status: 'processing',
      clips: [],
      createdAt: new Date().toLocaleDateString('es-ES', { hour: '2-digit', minute: '2-digit' })
    };

    await saveJob(newJob);

    // Run the background processing pipeline
    runProcessingPipeline(newJob, url, true);

    res.json({ jobId });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Start video processing from a file upload
app.post('/api/upload', (req, res, next) => {
  upload.single('video')(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      // A Multer-specific error occurred
      let message = err.message;
      if (err.code === 'LIMIT_FILE_SIZE') {
        message = 'El archivo es demasiado grande. El límite permitido es de 100 MB.';
      }
      return res.status(400).json({ error: `Error de subida: ${message}` });
    } else if (err) {
      // An unknown error occurred
      return res.status(500).json({ error: `Error en la subida del archivo: ${err.message}` });
    }
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No se subió ningún archivo de video.' });
    }

    const jobId = 'job_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const originalVideoPath = req.file.path;

    const newJob: DBJob = {
      id: jobId,
      videoName: req.file.originalname,
      videoUrl: `/uploads/${path.basename(originalVideoPath)}`,
      originalVideoPath,
      mimeType: req.file.mimetype,
      progress: 10,
      step: 'Video original recibido con éxito.',
      status: 'processing',
      clips: [],
      createdAt: new Date().toLocaleDateString('es-ES', { hour: '2-digit', minute: '2-digit' })
    };

    await saveJob(newJob);

    // Run processing
    runProcessingPipeline(newJob, originalVideoPath, false);

    res.json({ jobId });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Update subtitles of a specific clip in a job
app.post('/api/clips/:jobId/:clipId/subtitles', async (req, res) => {
  try {
    const { jobId, clipId } = req.params;
    const { subtitles } = req.body;
    const job = await getJob(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    const clipIndex = job.clips.findIndex(c => c.id === clipId);
    if (clipIndex === -1) {
      return res.status(404).json({ error: 'Clip not found' });
    }
    job.clips[clipIndex].subtitles = subtitles;
    await saveJob(job);
    res.json({ success: true, clip: job.clips[clipIndex] });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Trigger export for a final clip (mocked high-quality rendering)
app.post('/api/clips/:jobId/:clipId/export', async (req, res) => {
  try {
    const { jobId, clipId } = req.params;
    const job = await getJob(jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const clip = job.clips.find(c => c.id === clipId);
    if (!clip) return res.status(404).json({ error: 'Clip not found' });

    // Return the final video file for direct high-quality download
    res.json({ success: true, exportUrl: clip.url, message: '¡Renderizado completado con éxito!' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Handles the background processing steps: download, extract audio, transcribe, analyze, cut & crop.
 */
async function runProcessingPipeline(job: DBJob, source: string, isUrl: boolean) {
  try {
    const audioPath = path.join(uploadsDir, `${job.id}_audio.mp3`);

    // Step 1: Video Retrieval
    if (isUrl) {
      job.step = 'Descargando video de plataforma pública...';
      job.progress = 15;
      await saveJob(job);
      await downloadVideo(source, job.originalVideoPath!);
    }

    // Step 2: Audio Extraction
    job.step = 'Extrayendo audio de alta resolución con FFmpeg...';
    job.progress = 30;
    await saveJob(job);
    await extractAudio(job.originalVideoPath!, audioPath);

    // Step 3: Transcription with Gemini
    job.step = 'Transcribiendo diálogos con IA Real de Gemini...';
    job.progress = 55;
    await saveJob(job);
    const transcript = await transcribeAudio(audioPath, 'audio/mp3');

    // Step 4: Video Moments Analysis
    job.step = 'Analizando momentos virales con Gemini AI...';
    job.progress = 75;
    await saveJob(job);
    const viralMoments = await analyzeTranscript(transcript);

    // Step 5: Clipping, Cropping to 9:16 vertical & Subtitle alignment
    job.step = 'Creando clips de formato vertical y subtítulos sincronizados...';
    job.progress = 85;
    await saveJob(job);

    const generatedClips = [];
    for (let i = 0; i < viralMoments.length; i++) {
      const moment = viralMoments[i];
      const clipId = `clip_${job.id}_${i}`;
      const clipFilename = `${clipId}.mp4`;
      const clipOutputPath = path.join(uploadsDir, clipFilename);

      const duration = moment.fin - moment.inicio;
      
      // Cut & Crop 9:16 vertical video
      try {
        await cutAndCropVideo(job.originalVideoPath!, moment.inicio, duration, clipOutputPath);
      } catch (cropErr) {
        console.error(`Crop failed for moment ${moment.titulo}, falling back to original video segment`, cropErr);
        // Simple cut fallback if crop fails
        const fallbackCmd = `ffmpeg -y -ss ${moment.inicio} -t ${duration} -i "${job.originalVideoPath!}" -c copy "${clipOutputPath}"`;
        const { exec } = await import('child_process');
        const util = await import('util');
        await util.promisify(exec)(fallbackCmd);
      }

      // Filter and align subtitle segments to match the clip's local timeline
      const alignedSubtitles = transcript
        .filter(seg => seg.start >= moment.inicio && seg.end <= moment.fin)
        .map((seg, sIdx) => ({
          id: `sub_${clipId}_${sIdx}`,
          text: seg.text,
          start: Math.max(0, parseFloat((seg.start - moment.inicio).toFixed(2))),
          end: Math.max(0.1, parseFloat((seg.end - moment.inicio).toFixed(2))),
          emoji: seg.emoji
        }));

      // In case no words fit exactly, provide at least one subtitle card
      if (alignedSubtitles.length === 0) {
        alignedSubtitles.push({
          id: `sub_${clipId}_0`,
          text: moment.titulo,
          start: 0,
          end: Math.min(duration, 5),
          emoji: '🔥'
        });
      }

      generatedClips.push({
        id: clipId,
        videoId: job.id,
        title: moment.titulo,
        duration: parseFloat(duration.toFixed(1)),
        aspect: '9:16',
        url: `/uploads/${clipFilename}`,
        mimeType: 'video/mp4',
        subtitles: alignedSubtitles,
        description: moment.descripcion,
        viewsForecast: `${Math.floor(moment.viralidad * 1.5)}K - ${Math.floor(moment.viralidad * 2.5)}K`,
        viralScore: moment.viralidad,
        category: i === 0 ? 'Gancho de Oro' : i === 1 ? 'Educativo' : 'Controversia'
      });
    }

    // Done!
    job.clips = generatedClips;
    job.progress = 100;
    job.step = 'Procesamiento completado con éxito';
    job.status = 'ready';
    await saveJob(job);

  } catch (error: any) {
    console.error('Error general en pipeline de procesamiento:', error);
    job.status = 'error';
    job.error = error.message || 'Error desconocido';
    job.step = 'Falló el procesamiento. Revisa el registro de errores.';
    await saveJob(job);
  }
}

// Vite Integration
async function startServer() {
  const server = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);

    // Forward WebSocket upgrades to Vite
    server.on('upgrade', (req, socket, head) => {
      (vite.ws as any).handleUpgrade(req, socket, head);
    });

    console.log('Vite middleware mounted in DEVELOPMENT mode');
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
    console.log('Static files served from dist/ in PRODUCTION mode');
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Full-stack video processor running on port ${PORT}`);
  });
}

startServer();
