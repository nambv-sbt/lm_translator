import * as vscode from 'vscode';
import { TranslationServiceManager } from './translationService';
import { getConfig } from './config';
import { getTranslationWebviewContent } from './webviewHtml';

/**
 * Sidebar View Provider for LM Translator
 */
export class TranslationViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'lmTranslator.view';

  private _view?: vscode.WebviewView;

  constructor(
    private readonly _extensionUri: vscode.Uri,
  ) { }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ) {
    this._view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        this._extensionUri
      ]
    };

    webviewView.webview.html = getTranslationWebviewContent(webviewView.webview, this._extensionUri);

    webviewView.webview.onDidReceiveMessage(async (data) => {
      switch (data.command) {
        case 'translate': {
          await this._translateText(data.text);
          break;
        }
        case 'getConfig': {
            this._sendConfig();
            break;
        }
        case 'updateTargetLanguage': {
            const config = vscode.workspace.getConfiguration('lmTranslator');
            await config.update('targetLanguage', data.language, vscode.ConfigurationTarget.Global);
            // Config listener in extension.ts will trigger status update, but we should also update view
            this._sendConfig();
            break;
        }
      }
    });

    // Send initial config
    setTimeout(() => this._sendConfig(), 500);
  }

  public async setTranslation(original: string, translated: string) {
    if (this._view) {
      this._view.show?.(true); // Focus the view
      this._view.webview.postMessage({
        command: 'setResult',
        original,
        translated
      });
    }
  }

  private async _translateText(text: string) {
      if (!this._view) { return; }
      const service = TranslationServiceManager.getInstance();

      this._view.webview.postMessage({ command: 'setLoading', loading: true });

      try {
        const result = await service.translate(text);
        this._view.webview.postMessage({
            command: 'setResult',
            original: result.originalText,
            translated: result.translatedText
        });
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Translation failed';
        this._view.webview.postMessage({
            command: 'setError',
            message: errorMessage
        });
      } finally {
        this._view.webview.postMessage({ command: 'setLoading', loading: false });
      }
  }

  private _sendConfig() {
    if (this._view) {
      this._view.webview.postMessage({
          command: 'setConfig',
          config: getConfig()
      });
    }
  }
}
