import { Button, Progress, Table, Tag, Upload, message, Space, InputNumber } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { RcFile } from 'antd/es/upload'
import { initUpload, uploadChunk, mergeChunks, cancelUpload, directUpload, generateImage, http } from '@/api/upload'
import { useRef, useState } from 'react'

type FileStatus = 'idle' | 'uploading' | 'paused' | 'completed' | 'error' | 'canceled'

type FileItem = {
  uid: string
  file: File
  name: string
  size: number
  hash?: string
  fileId?: string
  chunkSize: number
  chunkCount?: number
  uploadedIndices: Set<number>
  progress: number
  status: FileStatus
  paused: boolean
  controllers: Map<number, AbortController>
}

const DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024
const CHUNK_THRESHOLD = 10 * 1024 * 1024
const MAX_CONCURRENCY = 3

function fingerprint(file: File) {
  return `${file.name}::${file.size}::${file.lastModified}::${file.type || ''}`
}

function sliceFile(file: File, chunkSize: number) {
  const chunks: Blob[] = []
  let offset = 0
  while (offset < file.size) {
    const end = Math.min(offset + chunkSize, file.size)
    chunks.push(file.slice(offset, end))
    offset = end
  }
  return chunks
}

async function computeHash(file: File) {
  const chunkSize = 4 * 1024 * 1024
  const chunks = [] as ArrayBuffer[]
  let offset = 0
  while (offset < file.size) {
    const end = Math.min(offset + chunkSize, file.size)
    const buf = await file.slice(offset, end).arrayBuffer()
    chunks.push(buf)
    offset = end
  }
  const full = new Blob(chunks)
  const digest = await crypto.subtle.digest('SHA-1', await full.arrayBuffer())
  const view = new Uint8Array(digest)
  let hex = ''
  for (let i = 0; i < view.length; i++) hex += view[i].toString(16).padStart(2, '0')
  return hex
}

export default function ImageUploader() {
  const [dataSource, setDataSource] = useState<FileItem[]>([])
  const [genSizeMB, setGenSizeMB] = useState<number>(12)
  // 全局指纹集
  const seenRef = useRef<Set<string>>(new Set())

  const addFiles = (files: File[]) => {
    // 表格已有文件的指纹集合 用于与本次选择做去重
    const existed = new Set(dataSource.map((x) => fingerprint(x.file)))
    // 创建本次选择内的局部指纹集合 localSeen ，防止同一批里重复文件被多次处理。
    const localSeen = new Set<string>()
    // 待加入的原始文件数组
    const toAdd: File[] = []
    files.forEach((f) => {
      const fp = fingerprint(f)
      if (existed.has(fp)) return
      if (seenRef.current.has(fp)) return
      if (localSeen.has(fp)) return
      localSeen.add(fp)
      toAdd.push(f)
    })
    if (toAdd.length === 0) return
    const next = toAdd.map((f) => ({
      uid: `${Date.now()}-${f.name}-${Math.random()}`,
      file: f,
      name: f.name,
      size: f.size,
      // 设定分片大小 chunkSize 为常量 DEFAULT_CHUNK_SIZE
      chunkSize: DEFAULT_CHUNK_SIZE,
      // 初始化已上传分片索引集合
      uploadedIndices: new Set<number>(),
      // 初始化进度为 0
      progress: 0,
      // 初始化状态为 idle
      status: 'idle' as FileStatus,
      // 初始化暂停状态为 false
      paused: false,
      // 初始化每个分片的 AbortController 映射 controllers
      controllers: new Map<number, AbortController>()
    }))
    const newFingerprints = next.map((n) => fingerprint(n.file))
    // 更新全局指纹集 seenRef.current ，添加新加入的文件指纹
    seenRef.current = new Set([...seenRef.current, ...newFingerprints])
    setDataSource((prev) => {
      const prevSet = new Set(prev.map((x) => fingerprint(x.file)))
      const filtered = next.filter((n) => !prevSet.has(fingerprint(n.file)))
      return filtered.length ? [...prev, ...filtered] : prev
    })
  }

  const startUpload = async (item: FileItem) => {
    try {
      if (item.status === 'completed' || item.status === 'uploading') return
      item.status = 'uploading'
      item.paused = false
      setDataSource((prev) => [...prev])
      if (item.size <= CHUNK_THRESHOLD) {
        const controller = new AbortController()
        item.controllers.set(-1, controller)
        const onProgress = (e: ProgressEvent) => {
          const pct = Math.floor((e.loaded / item.size) * 100)
          item.progress = Math.min(100, pct)
          setDataSource((prev) => [...prev])
        }
        await directUpload(item.file, item.name, controller.signal, onProgress)
        item.progress = 100
        item.status = 'completed'
        item.controllers.clear()
        setDataSource((prev) => [...prev])
        return
      }
      const hash = item.hash || fingerprint(item.file)
      item.hash = hash
      const initRes = await initUpload({
        fileName: item.name,
        fileSize: item.size,
        hash,
        chunkSize: item.chunkSize
      })
      const { fileId, uploaded } = initRes.data
      item.fileId = fileId
      const chunks = sliceFile(item.file, item.chunkSize)
      item.chunkCount = chunks.length
      const uploadedSet = new Set<number>(uploaded || [])
      item.uploadedIndices = uploadedSet
      let uploadedBytes = Array.from(uploadedSet).reduce((sum, idx) => sum + chunks[idx].size, 0)
      const inflight = new Map<number, number>()

      if (uploadedSet.size === chunks.length) {
        try {
          await mergeChunks(item.fileId!, item.name, chunks.length)
          item.progress = 100
          item.status = 'completed'
          setDataSource((prev) => [...prev])
        } catch {
          item.status = 'error'
          setDataSource((prev) => [...prev])
        }
        return
      }

      let nextIndex = 0
      const pickNext = () => {
        while (nextIndex < chunks.length) {
          const i = nextIndex
          nextIndex++
          if (!uploadedSet.has(i)) return i
        }
        return -1
      }

      let active = 0
      const schedule = () => {
        if (item.paused || item.status !== 'uploading') return
        while (active < MAX_CONCURRENCY) {
          const idx = pickNext()
          if (idx === -1) break
          active++
          const controller = new AbortController()
          item.controllers.set(idx, controller)
          const onProgress = (e: ProgressEvent) => {
            inflight.set(idx, e.loaded)
            let partial = 0
            inflight.forEach((v) => (partial += v))
            const totalUploaded = uploadedBytes + partial
            const pct = Math.floor((totalUploaded / item.size) * 100)
            item.progress = Math.min(100, pct)
            setDataSource((prev) => [...prev])
          }
          uploadChunk(item.fileId!, idx, chunks[idx], controller.signal, onProgress)
            .then(() => {
              uploadedSet.add(idx)
              uploadedBytes += chunks[idx].size
              item.controllers.delete(idx)
              inflight.delete(idx)
            })
            .catch((err) => {
              item.controllers.delete(idx)
              inflight.delete(idx)
              if (item.paused || item.status === 'canceled') return
              item.status = 'error'
              message.error(`${item.name} 第${idx + 1}片上传失败`)
            })
            .finally(async () => {
              active--
              setDataSource((prev) => [...prev])
              if (uploadedSet.size === chunks.length) {
                try {
                  await mergeChunks(item.fileId!, item.name, chunks.length)
                  item.progress = 100
                  item.status = 'completed'
                  setDataSource((prev) => [...prev])
                } catch {
                  item.status = 'error'
                  setDataSource((prev) => [...prev])
                }
                return
              }
              schedule()
            })
        }
      }
      schedule()
    } catch {
      item.status = 'error'
      setDataSource((prev) => [...prev])
    }
  }

  const pauseItem = (item: FileItem) => {
    if (item.status !== 'uploading') return
    item.paused = true
    item.status = 'paused'
    item.controllers.forEach((c) => c.abort())
    item.controllers.clear()
    setDataSource((prev) => [...prev])
  }

  const resumeItem = (item: FileItem) => {
    if (item.status !== 'paused') return
    item.paused = false
    item.status = 'uploading'
    setDataSource((prev) => [...prev])
    startUpload(item)
  }

  const cancelItem = async (item: FileItem) => {
    item.paused = true
    item.status = 'canceled'
    item.controllers.forEach((c) => c.abort())
    item.controllers.clear()
    setDataSource((prev) => [...prev])
    if (item.fileId) await cancelUpload(item.fileId)
  }

  const columns: ColumnsType<FileItem> = [
    { title: '文件名', dataIndex: 'name', key: 'name' },
    { title: '大小', dataIndex: 'size', key: 'size', render: (v: number) => `${(v / 1024 / 1024).toFixed(2)} MB` },
    { title: '进度', key: 'progress', render: (_, r) => <Progress percent={r.progress} /> },
    {
      title: '状态',
      key: 'status',
      render: (_, r) => {
        const map: Record<FileStatus, string> = {
          idle: 'default',
          uploading: 'processing',
          paused: 'warning',
          completed: 'success',
          error: 'error',
          canceled: 'default'
        }
        return <Tag color={map[r.status]}>{r.status}</Tag>
      }
    },
    {
      title: '操作',
      key: 'action',
      render: (_, r) => (
        <Space>
          <Button type="link" onClick={() => startUpload(r)} disabled={r.status === 'uploading' || r.status === 'completed'}>
            开始
          </Button>
          <Button type="link" onClick={() => pauseItem(r)} disabled={r.status !== 'uploading'}>
            暂停
          </Button>
          <Button type="link" onClick={() => resumeItem(r)} disabled={r.status !== 'paused'}>
            继续
          </Button>
          <Button type="link" danger onClick={() => cancelItem(r)} disabled={r.status === 'completed'}>
            取消
          </Button>
        </Space>
      )
    }
  ]

  return (
    <div className="file-list">
      <div className="uploader-toolbar">
        <Upload
          accept="*/*"
          multiple
          beforeUpload={() => false}
          showUploadList={false}
          customRequest={() => {}}
          onChange={(info) => {
            // console.log('🚀 ~ ImageUploader ~ info-------->', info);
            const files = info.fileList
              .map((f) => f.originFileObj as RcFile)
              .filter(Boolean)
            addFiles(files)
          }}
        >
          <Button type="primary">选择文件</Button>
        </Upload>
        <Button onClick={() => dataSource.forEach((i) => startUpload(i))}>开始上传</Button>
        <Button onClick={() => dataSource.forEach((i) => pauseItem(i))}>暂停全部</Button>
        <Button onClick={() => dataSource.forEach((i) => resumeItem(i))}>继续全部</Button>
        <Button danger onClick={() => dataSource.forEach((i) => cancelItem(i))}>取消全部</Button>
        <Space>
          <InputNumber min={1} value={genSizeMB} onChange={(v) => setGenSizeMB(Number(v || 1))} addonBefore="大小(MB)" />
          <Button
            onClick={async () => {
              try {
                const res = await generateImage(genSizeMB)
                const { url, fileName } = res.data
                const fileUrl = new URL(url, http.defaults.baseURL).href
                const resp = await fetch(fileUrl)
                if (!resp.ok) {
                  message.error('下载失败：文件未找到')
                  return
                }
                const blob = await resp.blob()
                const objectUrl = URL.createObjectURL(blob)
                const a = document.createElement('a')
                a.href = objectUrl
                a.download = fileName || 'generated.jpg'
                document.body.appendChild(a)
                a.click()
                a.remove()
                setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
                message.success(`已生成 ${genSizeMB}MB 图片并下载`)
              } catch {
                message.error('生成图片失败')
              }
            }}
          >
            生成测试图片并下载
          </Button>
        </Space>
      </div>
      <Table rowKey="uid" columns={columns} dataSource={dataSource} pagination={false} />
    </div>
  )
}
