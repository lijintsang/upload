import axios from 'axios'

const baseURL = import.meta.env.VITE_API_BASE || 'http://localhost:3001'

export const http = axios.create({ baseURL })

export function initUpload(data: {
  fileName: string
  fileSize: number
  hash: string
  chunkSize: number
}) {
  return http.post('/upload/init', data)
}

export function getStatus(fileId: string) {
  return http.get('/upload/status', { params: { fileId } })
}

export function uploadChunk(
  fileId: string,
  index: number,
  chunk: Blob,
  signal?: AbortSignal,
  onUploadProgress?: (e: ProgressEvent) => void
) {
  const form = new FormData()
  form.append('chunk', chunk)
  form.append('index', String(index))
  form.append('fileId', fileId)
  return http.post('/upload/chunk', form, {
    signal,
    onUploadProgress
  })
}

export function mergeChunks(fileId: string, fileName: string, chunkCount: number) {
  return http.post('/upload/merge', { fileId, fileName, chunkCount })
}

export function cancelUpload(fileId: string) {
  return http.delete('/upload/cancel', { params: { fileId } })
}

export function directUpload(
  file: Blob,
  fileName: string,
  signal?: AbortSignal,
  onUploadProgress?: (e: ProgressEvent) => void
) {
  const form = new FormData()
  form.append('file', file)
  form.append('fileName', fileName)
  return http.post('/upload/direct', form, { signal, onUploadProgress })
}

export function generateImage(sizeMB: number, width?: number, color?: string) {
  return http.post('/tools/generate-image', { sizeMB, width, color })
}
