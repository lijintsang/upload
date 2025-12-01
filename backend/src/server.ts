import express, { Request, Response } from 'express'
import cors from 'cors'
import multer from 'multer'
import fs from 'fs-extra'
import path from 'path'
import sharp from 'sharp'

const app = express()
app.use(cors())
app.use(express.json())

const root = path.resolve(__dirname, '..')
const uploadRoot = path.join(root, 'uploads')
const filesRoot = path.join(root, 'files')

const upload = multer({ storage: multer.memoryStorage() })

app.post('/upload/init', async (req: Request, res: Response) => {
  const { fileName, fileSize, hash, chunkSize } = req.body as {
    fileName: string
    fileSize: number
    hash: string
    chunkSize: number
  }
  if (!fileName || !fileSize || !hash || !chunkSize) {
    res.status(400).json({ message: 'bad request' })
    return
  }
  const fileId = String(hash).replace(/[^a-zA-Z0-9._-]/g, '_')
  const dir = path.join(uploadRoot, fileId)
  await fs.ensureDir(dir)
  const files = await fs.readdir(dir).catch(() => [])
  const uploaded = files
    .map((f: string) => parseInt(f, 10))
    .filter((n: number) => Number.isFinite(n))
    .sort((a: number, b: number) => a - b)
  res.json({ fileId, uploaded })
})

app.get('/upload/status', async (req: Request, res: Response) => {
  const fileId = String(req.query.fileId || '').replace(/[^a-zA-Z0-9._-]/g, '_')
  if (!fileId) {
    res.status(400).json({ message: 'bad request' })
    return
  }
  const dir = path.join(uploadRoot, fileId)
  const files = await fs.readdir(dir).catch(() => [])
  const uploaded = files
    .map((f: string) => parseInt(f, 10))
    .filter((n: number) => Number.isFinite(n))
    .sort((a: number, b: number) => a - b)
  res.json({ fileId, uploaded })
})

app.post('/upload/chunk', upload.single('chunk'), async (req: Request, res: Response) => {
  const indexRaw = (req.body as any).index
  const fileId = String((req.body as any).fileId || '').replace(/[^a-zA-Z0-9._-]/g, '_')
  if (!req.file || indexRaw === undefined || !fileId) {
    res.status(400).json({ message: 'bad request' })
    return
  }
  const dir = path.join(uploadRoot, fileId)
  await fs.ensureDir(dir)
  const target = path.join(dir, String(parseInt(String(indexRaw), 10)))
  await fs.writeFile(target, req.file.buffer)
  res.json({ ok: true })
})

app.post('/upload/direct', upload.single('file'), async (req: Request, res: Response) => {
  const fileName = String((req.body as any).fileName || (req.file?.originalname ?? 'unknown'))
  if (!req.file) {
    res.status(400).json({ message: 'bad request' })
    return
  }
  await fs.ensureDir(filesRoot)
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_')
  const target = path.join(filesRoot, `${Date.now()}-${safeName}`)
  await fs.writeFile(target, req.file.buffer)
  res.json({ url: `/files/${path.basename(target)}` })
})

app.post('/tools/generate-image', async (req: Request, res: Response) => {
  const { sizeMB, width } = req.body as { sizeMB: number; width?: number }
  const targetMB = Number(sizeMB)
  if (!targetMB || targetMB <= 0) {
    res.status(400).json({ message: 'bad request' })
    return
  }
  const bytesTarget = Math.floor(targetMB * 1024 * 1024)
  const w = Math.max(64, Math.min(4096, Number(width || 2048)))
  await fs.ensureDir(filesRoot)
  let fileName = `generated-${targetMB}MB-${Date.now()}.jpg`
  let target = path.join(filesRoot, fileName)
  let finalFileName = fileName
  let finalTarget = target
  let h = Math.max(64, Math.min(4096, Math.ceil(bytesTarget / (w * 2))))
  let lowQ = 10
  let highQ = 95
  let q = 85
  for (let iter = 0; iter < 6; iter++) {
    const buf = Buffer.allocUnsafe(w * h * 3)
    for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(Math.random() * 256)
    const img = sharp(buf, { raw: { width: w, height: h, channels: 3 } })
    fileName = `generated-${targetMB}MB-${Date.now()}.jpg`
    target = path.join(filesRoot, fileName)
    await img.jpeg({ quality: q, chromaSubsampling: '4:4:4' }).toFile(target)
    const stat = await fs.stat(target)
    const size = stat.size
    finalFileName = fileName
    finalTarget = target
    if (size >= bytesTarget * 0.95 && size <= bytesTarget * 1.05) break
    if (size < bytesTarget) {
      lowQ = q
      q = Math.min(95, Math.floor((q + highQ) / 2))
      if (q >= 95 && size < bytesTarget) h = Math.min(4096, Math.ceil(h * 1.5))
    } else {
      highQ = q
      q = Math.max(10, Math.floor((q + lowQ) / 2))
      if (q <= 10 && size > bytesTarget) h = Math.max(64, Math.ceil(h * 0.75))
    }
  }
  // ensure final size <= target, then pad to exact
  let finalStat = await fs.stat(finalTarget)
  if (finalStat.size > bytesTarget) {
    for (let tries = 0; tries < 3 && finalStat.size > bytesTarget; tries++) {
      const h2 = Math.max(64, Math.floor((h * bytesTarget) / finalStat.size))
      const q2 = Math.max(10, Math.floor((q + lowQ) / 2))
      const buf2 = Buffer.allocUnsafe(w * h2 * 3)
      for (let i = 0; i < buf2.length; i++) buf2[i] = Math.floor(Math.random() * 256)
      const img2 = sharp(buf2, { raw: { width: w, height: h2, channels: 3 } })
      finalFileName = `generated-${targetMB}MB-${Date.now()}.jpg`
      finalTarget = path.join(filesRoot, finalFileName)
      await img2.jpeg({ quality: q2, chromaSubsampling: '4:4:4' }).toFile(finalTarget)
      finalStat = await fs.stat(finalTarget)
    }
  }
  if (finalStat.size < bytesTarget) {
    let remaining = bytesTarget - finalStat.size
    while (remaining > 0) {
      const chunkSize = Math.min(remaining, 1024 * 1024)
      const pad = Buffer.alloc(chunkSize)
      await fs.appendFile(finalTarget, pad)
      remaining -= chunkSize
    }
  }
  res.json({ url: `/files/${finalFileName}`, fileName: finalFileName })
})

app.post('/upload/merge', async (req: Request, res: Response) => {
  const { fileId, fileName, chunkCount } = req.body as {
    fileId: string
    fileName: string
    chunkCount: number
  }
  if (!fileId || !fileName || !chunkCount) {
    res.status(400).json({ message: 'bad request' })
    return
  }
  const safeId = String(fileId).replace(/[^a-zA-Z0-9._-]/g, '_')
  const safeName = String(fileName).replace(/[^a-zA-Z0-9._-]/g, '_')
  const dir = path.join(uploadRoot, safeId)
  await fs.ensureDir(filesRoot)
  const target = path.join(filesRoot, `${safeId}-${safeName}`)
  const ws = await fs.createWriteStream(target)
  for (let i = 0; i < Number(chunkCount); i++) {
    const chunkPath = path.join(dir, String(i))
    const exists = await fs.pathExists(chunkPath)
    if (!exists) {
      res.status(400).json({ message: `missing chunk ${i}` })
      return
    }
    await new Promise<void>((resolve, reject) => {
      const rs = fs.createReadStream(chunkPath)
      rs.on('error', reject)
      ws.on('error', reject)
      rs.on('end', resolve)
      rs.pipe(ws, { end: false })
    })
  }
  await new Promise<void>((r) => ws.end(r))
  res.json({ url: `/files/${safeId}-${safeName}` })
})

app.delete('/upload/cancel', async (req: Request, res: Response) => {
  const fileId = String(req.query.fileId || '').replace(/[^a-zA-Z0-9._-]/g, '_')
  if (!fileId) {
    res.status(400).json({ message: 'bad request' })
    return
  }
  const dir = path.join(uploadRoot, fileId)
  await fs.remove(dir).catch(() => {})
  const files = await fs.readdir(filesRoot).catch(() => [])
  await Promise.all(
    files.filter((f: string) => f.startsWith(fileId)).map((f: string) => fs.remove(path.join(filesRoot, f)))
  )
  res.json({ ok: true })
})

app.use('/files', express.static(filesRoot))

const port = Number(process.env.PORT || 3001)
async function bootstrap() {
  await fs.ensureDir(uploadRoot)
  await fs.ensureDir(filesRoot)
  app.use('/files', express.static(filesRoot))
  app.listen(port, () => {
    console.log(`server:${port}`)
  })
}
bootstrap()
