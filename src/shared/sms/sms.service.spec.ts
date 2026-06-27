import 'reflect-metadata';
import { InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import twilioFn from 'twilio';
import { SmsService } from './sms.service';

// ── twilio mock ───────────────────────────────────────────────────────────────
// Replaces the twilio factory with a jest.fn() so we can control the client
// returned to the service and inspect calls to messages.create.
jest.mock('twilio', () => ({ default: jest.fn(), __esModule: true }));

// ─────────────────────────────────────────────────────────────────────────────

const ACCOUNT_SID = 'AC-test-account-sid';
const AUTH_TOKEN = 'test-auth-token';
const FROM_NUMBER = '+15550001234';

function makeConfigService(overrides: Record<string, string | undefined> = {}): ConfigService {
  const defaults: Record<string, string> = {
    TWILIO_ACCOUNT_SID: ACCOUNT_SID,
    TWILIO_AUTH_TOKEN: AUTH_TOKEN,
    TWILIO_PHONE_NUMBER: FROM_NUMBER,
  };
  return {
    get: jest.fn((key: string) => (key in overrides ? overrides[key] : defaults[key])),
  } as unknown as ConfigService;
}

describe('SmsService', () => {
  let service: SmsService;
  let mockCreate: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();

    // Fresh Twilio mock client for every test
    mockCreate = jest.fn().mockResolvedValue({ sid: 'SM-test-sid-123' });
    (twilioFn as jest.Mock).mockReturnValue({ messages: { create: mockCreate } });

    service = new SmsService(makeConfigService());
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ──────────────────────────────────────────────────────────────────────────
  // sendVerificationCode
  // ──────────────────────────────────────────────────────────────────────────
  describe('sendVerificationCode', () => {
    it('should call sendSms with the correctly formatted OTP message', async () => {
      const spy = jest.spyOn(service, 'sendSms').mockResolvedValue(undefined);

      await service.sendVerificationCode('+15559876543', '482910');

      expect(spy).toHaveBeenCalledWith(
        '+15559876543',
        'Your Uzima verification code is 482910. It expires in 10 minutes.',
      );
    });

    it('should propagate errors thrown by sendSms', async () => {
      jest.spyOn(service, 'sendSms').mockRejectedValue(
        new InternalServerErrorException('Failed to send SMS'),
      );

      await expect(
        service.sendVerificationCode('+15559876543', '000000'),
      ).rejects.toThrow(InternalServerErrorException);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // sendSms – happy path
  // ──────────────────────────────────────────────────────────────────────────
  describe('sendSms – successful send', () => {
    it('should resolve without throwing when Twilio accepts the message', async () => {
      await expect(
        service.sendSms('+15551234567', 'Hello from tests'),
      ).resolves.not.toThrow();
    });

    it('should call twilio messages.create with the correct to, from, and body', async () => {
      await service.sendSms('+15551234567', 'Test message');

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockCreate).toHaveBeenCalledWith({
        to: '+15551234567',
        from: FROM_NUMBER,
        body: 'Test message',
      });
    });

    it('should initialise the Twilio client with the correct credentials', async () => {
      await service.sendSms('+15551234567', 'Test message');

      expect(twilioFn).toHaveBeenCalledWith(ACCOUNT_SID, AUTH_TOKEN);
    });

    it('should reuse the cached Twilio client across multiple sends', async () => {
      await service.sendSms('+15551111111', 'first');
      await service.sendSms('+15552222222', 'second');

      // Factory function should only be invoked once (lazy init + caching)
      expect(twilioFn).toHaveBeenCalledTimes(1);
      expect(mockCreate).toHaveBeenCalledTimes(2);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // sendSms – provider failure handling
  // ──────────────────────────────────────────────────────────────────────────
  describe('sendSms – provider failure handling', () => {
    it('should throw InternalServerErrorException when Twilio messages.create rejects', async () => {
      mockCreate.mockRejectedValueOnce(new Error('Network timeout'));

      await expect(
        service.sendSms('+15551234567', 'Test message'),
      ).rejects.toThrow(InternalServerErrorException);
    });

    it('should throw with message "Failed to send SMS" on Twilio error', async () => {
      mockCreate.mockRejectedValueOnce(new Error('21608 – Unverified number'));

      await expect(
        service.sendSms('+15551234567', 'Test message'),
      ).rejects.toThrow('Failed to send SMS');
    });

    it('should handle a non-Error object thrown by Twilio (unknown error path)', async () => {
      mockCreate.mockRejectedValueOnce('string error from sdk');

      await expect(
        service.sendSms('+15551234567', 'Test message'),
      ).rejects.toThrow(InternalServerErrorException);
    });

    it('should throw InternalServerErrorException when TWILIO_ACCOUNT_SID is missing', async () => {
      const svc = new SmsService(makeConfigService({ TWILIO_ACCOUNT_SID: undefined }));

      await expect(svc.sendSms('+15551234567', 'Test')).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    it('should throw InternalServerErrorException when TWILIO_AUTH_TOKEN is missing', async () => {
      const svc = new SmsService(makeConfigService({ TWILIO_AUTH_TOKEN: undefined }));

      await expect(svc.sendSms('+15551234567', 'Test')).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    it('should throw InternalServerErrorException when TWILIO_PHONE_NUMBER is missing', async () => {
      const svc = new SmsService(makeConfigService({ TWILIO_PHONE_NUMBER: undefined }));

      await expect(svc.sendSms('+15551234567', 'Test')).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    it('should throw "Twilio SMS is not configured" when credentials are absent', async () => {
      const svc = new SmsService(
        makeConfigService({ TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined }),
      );

      await expect(svc.sendSms('+15551234567', 'Test')).rejects.toThrow(
        'Twilio SMS is not configured',
      );
    });

    it('should throw "Twilio phone number is not configured" when phone number is absent', async () => {
      const svc = new SmsService(makeConfigService({ TWILIO_PHONE_NUMBER: undefined }));

      await expect(svc.sendSms('+15551234567', 'Test')).rejects.toThrow(
        'Twilio phone number is not configured',
      );
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Twilio client – lazy initialisation
  // ──────────────────────────────────────────────────────────────────────────
  describe('Twilio client initialisation', () => {
    it('should not call the twilio factory before the first send', () => {
      // Service just created — client factory must not have been called yet
      expect(twilioFn).not.toHaveBeenCalled();
    });

    it('should call the twilio factory exactly once on the first send', async () => {
      await service.sendSms('+15551234567', 'Test');
      expect(twilioFn).toHaveBeenCalledTimes(1);
    });
  });
});
