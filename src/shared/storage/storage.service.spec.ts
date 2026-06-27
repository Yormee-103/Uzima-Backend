/**
 * Unit tests for src/shared/storage/storage.service.ts
 *
 * Relationship note
 * -----------------
 * src/shared/storage/StorageService  – local filesystem backend (uploads/, GDPR exports,
 *   time-limited download tokens).  Registered as a @Global() module.
 * src/storage/StorageService         – AWS S3 backend (pre-signed URLs, media uploads).
 *   Non-global module with its own spec at src/storage/storage.service.spec.ts.
 *
 * These are distinct services with non-overlapping responsibilities; neither is a
 * duplicate of the other.
 */

import 'reflect-metadata';
import { Test, TestingModule } from '@nestjs/testing';
import { promises as fsPromises } from 'fs';
import * as uuidModule from 'uuid';
import * as cryptoModule from 'crypto';
import { join } from 'path';
import { StorageService } from './storage.service';

// ── fs mock ──────────────────────────────────────────────────────────────────
jest.mock('fs', () => ({
  promises: {
    access: jest.fn(),
    mkdir: jest.fn(),
    writeFile: jest.fn(),
    unlink: jest.fn(),
    stat: jest.fn(),
    readFile: jest.fn(),
  },
}));

// ── uuid mock ────────────────────────────────────────────────────────────────
jest.mock('uuid', () => ({ v4: jest.fn() }));

// ── crypto mock (preserve createHash; stub randomBytes) ──────────────────────
jest.mock('crypto', () => {
  const actual = jest.requireActual<typeof import('crypto')>('crypto');
  return { ...actual, randomBytes: jest.fn() };
});

// ─────────────────────────────────────────────────────────────────────────────

const MOCK_UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
// 32 bytes of 0xca → hex is 'ca' repeated 32 times
const MOCK_TOKEN_BYTES = Buffer.alloc(32, 0xca);
const MOCK_TOKEN_HEX = 'ca'.repeat(32);
const UPLOAD_DIR = join(process.cwd(), 'uploads');

describe('SharedStorageService (src/shared/storage)', () => {
  let service: StorageService;
  let mockFs: jest.Mocked<typeof fsPromises>;

  beforeEach(async () => {
    mockFs = fsPromises as jest.Mocked<typeof fsPromises>;

    // Default: all filesystem ops succeed silently
    mockFs.access.mockResolvedValue(undefined as any);
    mockFs.mkdir.mockResolvedValue(undefined as any);
    mockFs.writeFile.mockResolvedValue(undefined as any);
    mockFs.unlink.mockResolvedValue(undefined as any);

    (uuidModule.v4 as jest.Mock).mockReturnValue(MOCK_UUID);
    (cryptoModule.randomBytes as jest.Mock).mockReturnValue(MOCK_TOKEN_BYTES);

    const module: TestingModule = await Test.createTestingModule({
      providers: [StorageService],
    }).compile();

    service = module.get<StorageService>(StorageService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ──────────────────────────────────────────────────────────────────────────
  // getUploadDir
  // ──────────────────────────────────────────────────────────────────────────
  describe('getUploadDir', () => {
    it('should return the expected upload directory path', () => {
      expect(service.getUploadDir()).toBe(UPLOAD_DIR);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // fileExists
  // ──────────────────────────────────────────────────────────────────────────
  describe('fileExists', () => {
    it('should return true when fs.access resolves', async () => {
      mockFs.access.mockResolvedValueOnce(undefined as any);
      expect(await service.fileExists('/some/path/file.txt')).toBe(true);
    });

    it('should return false when fs.access rejects', async () => {
      mockFs.access.mockRejectedValueOnce(new Error('ENOENT'));
      expect(await service.fileExists('/missing/file.txt')).toBe(false);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // getFileStats
  // ──────────────────────────────────────────────────────────────────────────
  describe('getFileStats', () => {
    it('should return size and mtime when the file exists', async () => {
      const mockMtime = new Date('2024-06-01T10:00:00Z');
      mockFs.stat.mockResolvedValueOnce({ size: 4096, mtime: mockMtime } as any);

      const result = await service.getFileStats('/some/file.txt');
      expect(result).toEqual({ size: 4096, modified: mockMtime });
    });

    it('should return null when fs.stat throws', async () => {
      mockFs.stat.mockRejectedValueOnce(new Error('ENOENT'));
      expect(await service.getFileStats('/missing/file.txt')).toBeNull();
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // saveFile
  // ──────────────────────────────────────────────────────────────────────────
  describe('saveFile', () => {
    const file = Buffer.from('hello world');
    const originalName = 'report.pdf';
    const mimetype = 'application/pdf';

    it('should return a correct UploadResult without a subfolder', async () => {
      const result = await service.saveFile(file, originalName, mimetype);

      const expectedFilename = `${MOCK_UUID}-${originalName}`;
      const expectedPath = join(UPLOAD_DIR, expectedFilename);

      expect(result.filename).toBe(expectedFilename);
      expect(result.originalName).toBe(originalName);
      expect(result.mimetype).toBe(mimetype);
      expect(result.size).toBe(file.length);
      expect(result.url).toBe(`/uploads/${expectedFilename}`);
      expect(result.path).toBe(expectedPath);
      expect(mockFs.writeFile).toHaveBeenCalledWith(expectedPath, file);
    });

    it('should return a correct UploadResult with a subfolder', async () => {
      const result = await service.saveFile(file, originalName, mimetype, 'images');

      const expectedFilename = `${MOCK_UUID}-${originalName}`;
      const expectedPath = join(UPLOAD_DIR, 'images', expectedFilename);

      expect(result.url).toBe(`/uploads/images/${expectedFilename}`);
      expect(result.path).toBe(expectedPath);
      expect(mockFs.writeFile).toHaveBeenCalledWith(expectedPath, file);
    });

    it('should create the subfolder when it does not exist', async () => {
      // Constructor already consumed the default resolve in beforeEach.
      // Next access call (for the new subfolder) should reject so mkdir is triggered.
      mockFs.access.mockRejectedValueOnce(new Error('ENOENT'));

      await service.saveFile(file, originalName, mimetype, 'new-folder');

      expect(mockFs.mkdir).toHaveBeenCalledWith(
        join(UPLOAD_DIR, 'new-folder'),
        { recursive: true },
      );
    });

    it('should report size equal to the buffer byte length', async () => {
      const bigFile = Buffer.alloc(2048, 0xff);
      const result = await service.saveFile(bigFile, 'big.bin', 'application/octet-stream');
      expect(result.size).toBe(2048);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // deleteFile
  // ──────────────────────────────────────────────────────────────────────────
  describe('deleteFile', () => {
    it('should call fs.unlink with the supplied path', async () => {
      await service.deleteFile('/uploads/report.pdf');
      expect(mockFs.unlink).toHaveBeenCalledWith('/uploads/report.pdf');
    });

    it('should not throw when fs.unlink fails (error is swallowed)', async () => {
      mockFs.unlink.mockRejectedValueOnce(new Error('permission denied'));
      await expect(service.deleteFile('/locked/file.pdf')).resolves.not.toThrow();
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // deleteFileByUrl
  // ──────────────────────────────────────────────────────────────────────────
  describe('deleteFileByUrl', () => {
    it('should resolve a /uploads/ URL and call unlink with the correct absolute path', async () => {
      await service.deleteFileByUrl('/uploads/subdir/image.png');
      expect(mockFs.unlink).toHaveBeenCalledWith(join(UPLOAD_DIR, 'subdir', 'image.png'));
    });

    it('should handle a top-level file with no subdirectory', async () => {
      await service.deleteFileByUrl('/uploads/report.pdf');
      expect(mockFs.unlink).toHaveBeenCalledWith(join(UPLOAD_DIR, 'report.pdf'));
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // saveDataExport
  // ──────────────────────────────────────────────────────────────────────────
  describe('saveDataExport', () => {
    const userId = 'user-123';
    const payload = { email: 'user@example.com', recordCount: 5 };

    it('should return a DataExportResult with exportId, downloadToken, filePath, and expiresAt', async () => {
      const before = Date.now();
      const result = await service.saveDataExport(userId, payload);
      const after = Date.now();

      expect(result.exportId).toBe(MOCK_UUID);
      expect(result.downloadToken).toBe(MOCK_TOKEN_HEX);
      expect(result.filePath).toBeTruthy();
      // expiresAt should be ~24 h from now
      expect(result.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000);
      expect(result.expiresAt.getTime()).toBeLessThanOrEqual(after + 24 * 60 * 60 * 1000);
    });

    it('should write exactly two files (export content + token)', async () => {
      await service.saveDataExport(userId, payload);
      expect(mockFs.writeFile).toHaveBeenCalledTimes(2);
    });

    it('should persist the payload as formatted JSON in the export file', async () => {
      await service.saveDataExport(userId, payload);

      const [, writtenContent] = mockFs.writeFile.mock.calls[0];
      const parsed = JSON.parse((writtenContent as Buffer).toString('utf-8'));
      expect(parsed).toEqual(payload);
    });

    it('should write a token file containing userId, exportId, filePath, and expiresAt', async () => {
      await service.saveDataExport(userId, payload);

      const [, tokenJson] = mockFs.writeFile.mock.calls[1];
      const tokenData = JSON.parse(tokenJson as string);

      expect(tokenData.userId).toBe(userId);
      expect(tokenData.exportId).toBe(MOCK_UUID);
      expect(tokenData.filePath).toBeTruthy();
      expect(tokenData.expiresAt).toBeTruthy();
    });

    it('should store the token file under exports/.tokens/', async () => {
      await service.saveDataExport(userId, payload);

      const [tokenPath] = mockFs.writeFile.mock.calls[1];
      expect(tokenPath as string).toContain(join('exports', '.tokens'));
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // resolveDataExportDownload
  // ──────────────────────────────────────────────────────────────────────────
  describe('resolveDataExportDownload', () => {
    const token = MOCK_TOKEN_HEX;
    const userId = 'user-abc';
    const exportId = 'export-xyz';
    const exportFilePath = '/fake/uploads/exports/user-abc/export-xyz.json';

    const futureDate = new Date(Date.now() + 10 * 60 * 60 * 1000).toISOString(); // +10 h
    const pastDate = new Date(Date.now() - 60 * 1000).toISOString();            // -1 min

    const validTokenJson = JSON.stringify({
      userId,
      exportId,
      filePath: exportFilePath,
      expiresAt: futureDate,
    });

    const expiredTokenJson = JSON.stringify({
      userId,
      exportId,
      filePath: exportFilePath,
      expiresAt: pastDate,
    });

    it('should return null when the token file does not exist', async () => {
      mockFs.access.mockRejectedValueOnce(new Error('ENOENT')); // token file missing
      expect(await service.resolveDataExportDownload(token)).toBeNull();
    });

    it('should return null and delete both files when the token is expired', async () => {
      // token file exists, export file exists → both should be cleaned up
      mockFs.access.mockResolvedValue(undefined as any);
      mockFs.readFile.mockResolvedValueOnce(expiredTokenJson as any);

      const result = await service.resolveDataExportDownload(token);

      expect(result).toBeNull();
      expect(mockFs.unlink).toHaveBeenCalled(); // token file removed
    });

    it('should return null when the export file no longer exists', async () => {
      mockFs.access
        .mockResolvedValueOnce(undefined as any)   // token file exists
        .mockRejectedValueOnce(new Error('ENOENT')); // export file missing
      mockFs.readFile.mockResolvedValueOnce(validTokenJson as any);

      expect(await service.resolveDataExportDownload(token)).toBeNull();
    });

    it('should return userId, exportId, and filePath for a valid non-expired token', async () => {
      // Default access mock resolves → all files "exist"
      mockFs.readFile.mockResolvedValueOnce(validTokenJson as any);

      const result = await service.resolveDataExportDownload(token);

      expect(result).toEqual({ userId, exportId, filePath: exportFilePath });
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // buildDataExportDownloadUrl
  // ──────────────────────────────────────────────────────────────────────────
  describe('buildDataExportDownloadUrl', () => {
    const savedAppUrl = process.env.APP_URL;

    afterEach(() => {
      if (savedAppUrl === undefined) {
        delete process.env.APP_URL;
      } else {
        process.env.APP_URL = savedAppUrl;
      }
    });

    it('should use the provided baseUrl', () => {
      const url = service.buildDataExportDownloadUrl('tok', 'https://api.example.com');
      expect(url).toBe('https://api.example.com/users/data-export/download?token=tok');
    });

    it('should strip a trailing slash from baseUrl', () => {
      const url = service.buildDataExportDownloadUrl('tok', 'https://api.example.com/');
      expect(url).toBe('https://api.example.com/users/data-export/download?token=tok');
    });

    it('should fall back to APP_URL when no baseUrl is provided', () => {
      process.env.APP_URL = 'https://env.example.com';
      const url = service.buildDataExportDownloadUrl('tok');
      expect(url).toBe('https://env.example.com/users/data-export/download?token=tok');
    });

    it('should fall back to localhost:3001 when neither baseUrl nor APP_URL is set', () => {
      delete process.env.APP_URL;
      const url = service.buildDataExportDownloadUrl('tok');
      expect(url).toBe('http://localhost:3001/users/data-export/download?token=tok');
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // hashDownloadToken
  // ──────────────────────────────────────────────────────────────────────────
  describe('hashDownloadToken', () => {
    it('should return the SHA-256 hex digest of the input', () => {
      const token = 'mysecrettoken';
      const { createHash } = jest.requireActual<typeof import('crypto')>('crypto');
      const expected = createHash('sha256').update(token).digest('hex');
      expect(service.hashDownloadToken(token)).toBe(expected);
    });

    it('should return a 64-character lowercase hex string', () => {
      expect(service.hashDownloadToken('any-token')).toMatch(/^[0-9a-f]{64}$/);
    });

    it('should be deterministic — same input always yields the same hash', () => {
      expect(service.hashDownloadToken('abc')).toBe(service.hashDownloadToken('abc'));
    });

    it('should produce different hashes for different tokens', () => {
      expect(service.hashDownloadToken('token-a')).not.toBe(service.hashDownloadToken('token-b'));
    });
  });
});
