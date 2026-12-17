import * as vscode from 'vscode';
import { ITranslationService } from './translationService';
import { TranslationResult } from './types';
import { getConfig } from './config';
import {
  createProxyFetch,
  formatErrorDetails,
  isCertificateError,
  ProxySettings,
  RequestFunction
} from './proxyFetch';
// google-translate-api-x is ESM, so we use dynamic import in methods
// check isAvailable and translate methods


export class GoogleTranslateService implements ITranslationService {
  private static instance: GoogleTranslateService;
  private translationCache: Map<string, TranslationResult> = new Map();
  private outputChannel: vscode.OutputChannel;
  private lastRequestTime: number = 0;
  private readonly minRequestInterval: number = 1000; // Minimum 1 second between requests
  private readonly maxRetries: number = 3;
  private readonly baseRetryDelay: number = 2000; // 2 seconds base delay
  private readonly requestFn: RequestFunction;
  private lastAvailabilityError: string = '';

  private constructor() {
    this.outputChannel = vscode.window.createOutputChannel('LM Translator - Google');
    this.requestFn = createProxyFetch({
      getSettings: () => this.getProxySettings()
    });
  }

  private getProxySettings(): ProxySettings {
    const config = getConfig();
    const httpConfig = vscode.workspace.getConfiguration('http');
    return {
      extensionProxy: config.proxy,
      vscodeProxy: httpConfig.get<string>('proxy'),
      vscodeProxySupport: httpConfig.get<string>('proxySupport'),
      vscodeProxyAuthorization: httpConfig.get<string>('proxyAuthorization'),
      vscodeNoProxy: httpConfig.get<string[]>('noProxy'),
      proxyStrictSSL: httpConfig.get<boolean>('proxyStrictSSL', true)
    };
  }

  public static getInstance(): GoogleTranslateService {
    if (!GoogleTranslateService.instance) {
        GoogleTranslateService.instance = new GoogleTranslateService();
    }
    return GoogleTranslateService.instance;
  }

  /**
   * Sleep utility for delays
   */
  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Rate limiting: ensure minimum interval between requests
   */
  private async enforceRateLimit(): Promise<void> {
    const now = Date.now();
    const timeSinceLastRequest = now - this.lastRequestTime;
    if (timeSinceLastRequest < this.minRequestInterval) {
      const waitTime = this.minRequestInterval - timeSinceLastRequest;
      await this.sleep(waitTime);
    }
    this.lastRequestTime = Date.now();
  }

  /**
   * Translate with retry logic and exponential backoff
   */
  public async translate(text: string, targetLanguage?: string): Promise<TranslationResult> {
    const config = getConfig();
    const lang = targetLanguage || config.targetLanguage;
    const cacheKey = `${text}:${lang}`;

    // Check cache first
    if (this.translationCache.has(cacheKey)) {
      return this.translationCache.get(cacheKey)!;
    }

    // Retry loop with exponential backoff
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        // Enforce rate limiting before each request
        await this.enforceRateLimit();

        // The library's translate function
        // Default auto detect source
        // @ts-ignore
        const { default: translate } = await import('google-translate-api-x');
        // @ts-ignore
        const res = await translate(text, { to: lang, client: 'gtx', requestFunction: this.requestFn });

        const result: TranslationResult = {
          originalText: text,
          translatedText: res.text,
          targetLanguage: lang,
          detectedLanguage: res.from?.language?.iso,
          timestamp: Date.now()
        };

        this.translationCache.set(cacheKey, result);

        // Log successful retry if applicable
        if (attempt > 0) {
          this.outputChannel.appendLine(`[SUCCESS] Translation succeeded after ${attempt} retry(ries)`);
        }

        return result;

      } catch (error: any) {
        const errorDetails = formatErrorDetails(error);
        const isRateLimitError = errorDetails.includes('Too Many Requests') ||
                                  errorDetails.includes('429');
        const isLastAttempt = attempt === this.maxRetries;

        // Log the error
        this.outputChannel.appendLine(`[ERROR] ${new Date().toISOString()}`);
        this.outputChannel.appendLine(`Google Translate Request Failed (Attempt ${attempt + 1}/${this.maxRetries + 1})`);
        this.outputChannel.appendLine(`Text: ${text.substring(0, 100)}${text.length > 100 ? '...' : ''}`);
        this.outputChannel.appendLine(`Target Language: ${lang}`);
        this.outputChannel.appendLine(`Error: ${errorDetails}`);

        // If it's a rate limit error and not the last attempt, retry with backoff
        if (isRateLimitError && !isLastAttempt) {
          const retryDelay = this.baseRetryDelay * Math.pow(2, attempt); // Exponential backoff
          this.outputChannel.appendLine(`Rate limit hit. Retrying in ${retryDelay}ms...`);
          this.outputChannel.appendLine('---');
          await this.sleep(retryDelay);
          continue; // Retry
        }

        // If it's the last attempt or a different error, log and throw
        if (error.stack) {
          this.outputChannel.appendLine(`Stack: ${error.stack}`);
        }
        this.outputChannel.appendLine('---');
        console.error('Google Translate Error:', errorDetails, error);

        // Provide more helpful error message for rate limiting
        if (isRateLimitError) {
          throw new Error(`Google Translate rate limit exceeded. Please wait a moment and try again.`);
        }

        if (isCertificateError(error)) {
          throw new Error(
            `Google Translate SSL certificate error: ${errorDetails}. If behind a corporate proxy with SSL inspection, configure NODE_EXTRA_CA_CERTS or http.proxyStrictSSL.`
          );
        }

        throw new Error(`Google Translate failed: ${errorDetails}`);
      }
    }

    // This should never be reached, but TypeScript needs it
    throw new Error('Translation failed after all retries');
  }

  public getCachedResult(text: string, targetLanguage?: string): TranslationResult | undefined {
    const config = getConfig();
    const lang = targetLanguage || config.targetLanguage;
    const cacheKey = `${text}:${lang}`;
    return this.translationCache.get(cacheKey);
  }

  public async isAvailable(): Promise<boolean> {
    try {
      // Simple test translation
      // @ts-ignore
      const { default: translate } = await import('google-translate-api-x');
      // @ts-ignore
      await translate('Hello', { to: 'es', client: 'gtx', requestFunction: this.requestFn });
      if (this.lastAvailabilityError) {
        this.outputChannel.appendLine(`[INFO] ${new Date().toISOString()} Google Translate connection restored.`);
        this.lastAvailabilityError = '';
      }
      return true;
    } catch (e) {
      const details = formatErrorDetails(e);
      if (details !== this.lastAvailabilityError) {
        this.lastAvailabilityError = details;
        this.outputChannel.appendLine(`[WARN] ${new Date().toISOString()} Google Translate availability check failed: ${details}`);
        console.error('Google Translate availability check failed:', details);
      }
      return false;
    }
  }

  public clearCache(): void {
    this.translationCache.clear();
  }
}
