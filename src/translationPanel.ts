import * as vscode from 'vscode';
import { TranslationServiceManager } from './translationService';
import { getConfig } from './config';
import { getTranslationWebviewContent } from './webviewHtml';

/**
 * Translation Panel - Webview for manual translation
 */
export class TranslationPanel {
  public static currentPanel: TranslationPanel | undefined;
  public static readonly viewType = 'lmTranslator.panel';

  private readonly _panel: vscode.WebviewPanel;
  private readonly _extensionUri: vscode.Uri;
  private _disposables: vscode.Disposable[] = [];

  /**
   * Create or show the panel
   */
  public static createOrShow(extensionUri: vscode.Uri): TranslationPanel {
    const column = vscode.ViewColumn.Beside;

    if (TranslationPanel.currentPanel) {
      TranslationPanel.currentPanel._panel.reveal(column);
      return TranslationPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      TranslationPanel.viewType,
      'LM Translator',
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [extensionUri]
      }
    );

    TranslationPanel.currentPanel = new TranslationPanel(panel, extensionUri);
    return TranslationPanel.currentPanel;
  }

  private constructor(panel: vscode.WebviewPanel, extensionUri: vscode.Uri) {
    this._panel = panel;
    this._extensionUri = extensionUri;

    this._update();

    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);

    // Handle messages from webview
    this._panel.webview.onDidReceiveMessage(
      async (message) => {
        switch (message.command) {
          case 'translate':
            await this._translateText(message.text);
            break;
          case 'getConfig':
            this._sendConfig();
            break;
          case 'updateTargetLanguage':
            const config = vscode.workspace.getConfiguration('lmTranslator');
            await config.update('targetLanguage', message.language, vscode.ConfigurationTarget.Global);
            this._sendConfig();
            break;
        }
      },
      null,
      this._disposables
    );
  }

  /**
   * Set translation result in panel
   */
  public setTranslation(original: string, translated: string): void {
    this._panel.webview.postMessage({
      command: 'setResult',
      original,
      translated
    });
  }

  /**
   * Set error message in panel
   */
  public setError(message: string): void {
    this._panel.webview.postMessage({
      command: 'setError',
      message
    });
  }

  /**
   * Translate text and send result to panel
   */
  private async _translateText(text: string): Promise<void> {
    const service = TranslationServiceManager.getInstance();

    this._panel.webview.postMessage({ command: 'setLoading', loading: true });

    try {
      const result = await service.translate(text);
      this.setTranslation(result.originalText, result.translatedText);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Translation failed';
      this.setError(errorMessage);
    } finally {
      this._panel.webview.postMessage({ command: 'setLoading', loading: false });
    }
  }

  /**
   * Send current config to panel
   */
  private _sendConfig(): void {
    const config = getConfig();
    this._panel.webview.postMessage({
      command: 'setConfig',
      config
    });
  }

  /**
   * Update webview content
   */
  private _update(): void {
    this._panel.webview.html = getTranslationWebviewContent(this._panel.webview, this._extensionUri);
  }

  /**
   * Dispose the panel
   */
  public dispose(): void {
    TranslationPanel.currentPanel = undefined;

    this._panel.dispose();

    while (this._disposables.length) {
      const disposable = this._disposables.pop();
      if (disposable) {
        disposable.dispose();
      }
    }
  }
}
