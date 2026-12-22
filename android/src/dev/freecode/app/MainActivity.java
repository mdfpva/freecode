package dev.freecode.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.view.ViewGroup;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/**
 * Minimal Android WebView shell around the bundled FreeCode PWA.
 *
 * Assets are served from res/../assets/web through a synthetic HTTPS origin
 * (https://appassets.androidplatform.net) so localStorage, service workers,
 * and CORS behave like a normal secure web origin. Local browser mode works
 * fully offline; remote mode connects to a `freecode serve` instance.
 */
public class MainActivity extends Activity {
  private static final String APP_HOST = "appassets.androidplatform.net";
  private static final String START_URL = "https://" + APP_HOST + "/index.html";
  private WebView webView;

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    webView = new WebView(this);
    webView.setBackgroundColor(Color.rgb(11, 15, 23));

    WebSettings settings = webView.getSettings();
    settings.setJavaScriptEnabled(true);
    settings.setDomStorageEnabled(true);
    settings.setDatabaseEnabled(true);
    settings.setAllowFileAccess(false);
    settings.setAllowContentAccess(false);
    settings.setSupportZoom(false);
    settings.setBuiltInZoomControls(false);
    // The app shell is served over HTTPS; allow user-configured HTTP providers and LAN servers.
    settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);

    webView.setWebViewClient(
        new WebViewClient() {
          @Override
          public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            if (url != null && APP_HOST.equals(url.getHost())) {
              return serveAsset(url.getPath());
            }
            return super.shouldInterceptRequest(view, request);
          }

          @Override
          public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            if (url == null) return false;
            if (APP_HOST.equals(url.getHost())) return false;
            try {
              startActivity(new Intent(Intent.ACTION_VIEW, url));
            } catch (Exception ignored) {
              // No browser available; keep the WebView where it is.
            }
            return true;
          }
        });

    webView.setWebChromeClient(
        new WebChromeClient() {
          @Override
          public boolean onJsAlert(WebView view, String url, String message, final JsResult result) {
            new AlertDialog.Builder(MainActivity.this)
                .setMessage(message)
                .setPositiveButton(android.R.string.ok, (dialog, which) -> result.confirm())
                .setOnCancelListener(dialog -> result.cancel())
                .show();
            return true;
          }

          @Override
          public boolean onJsConfirm(WebView view, String url, String message, final JsResult result) {
            new AlertDialog.Builder(MainActivity.this)
                .setMessage(message)
                .setPositiveButton(android.R.string.ok, (dialog, which) -> result.confirm())
                .setNegativeButton(android.R.string.cancel, (dialog, which) -> result.cancel())
                .setOnCancelListener(dialog -> result.cancel())
                .show();
            return true;
          }

          @Override
          public boolean onJsPrompt(
              WebView view, String url, String message, String defaultValue, final JsPromptResult result) {
            final EditText input = new EditText(MainActivity.this);
            input.setInputType(InputType.TYPE_CLASS_TEXT);
            input.setText(defaultValue == null ? "" : defaultValue);
            new AlertDialog.Builder(MainActivity.this)
                .setMessage(message)
                .setView(input)
                .setPositiveButton(
                    android.R.string.ok, (dialog, which) -> result.confirm(input.getText().toString()))
                .setNegativeButton(android.R.string.cancel, (dialog, which) -> result.cancel())
                .setOnCancelListener(dialog -> result.cancel())
                .show();
            return true;
          }
        });

    setContentView(
        webView,
        new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

    if (savedInstanceState != null) {
      webView.restoreState(savedInstanceState);
    } else {
      webView.loadUrl(START_URL);
    }
  }

  private WebResourceResponse serveAsset(String rawPath) {
    String relative = rawPath == null ? "" : rawPath;
    while (relative.startsWith("/")) relative = relative.substring(1);
    if (relative.isEmpty()) relative = "index.html";
    if (relative.contains("..") || relative.contains("\\")) {
      return textResponse(403, "Forbidden");
    }

    WebResourceResponse asset = readAsset(relative);
    if (asset != null) return asset;
    // SPA fallback for extensionless paths; real asset misses stay 404.
    if (!relative.contains(".")) {
      asset = readAsset("index.html");
      if (asset != null) return asset;
    }
    return textResponse(404, "Not found");
  }

  private WebResourceResponse readAsset(String relative) {
    try {
      InputStream stream = getAssets().open("web/" + relative);
      String mime = guessMime(relative);
      boolean textual =
          mime.startsWith("text/")
              || mime.contains("javascript")
              || mime.contains("json")
              || mime.contains("svg")
              || mime.contains("manifest");
      Map<String, String> headers = new HashMap<>();
      headers.put("Cache-Control", "no-cache");
      headers.put("X-Content-Type-Options", "nosniff");
      return new WebResourceResponse(
          mime, textual ? "utf-8" : null, 200, "OK", headers, stream);
    } catch (IOException error) {
      return null;
    }
  }

  private static WebResourceResponse textResponse(int status, String message) {
    Map<String, String> headers = new HashMap<>();
    headers.put("Content-Type", "text/plain; charset=utf-8");
    return new WebResourceResponse(
        "text/plain",
        "utf-8",
        status,
        status == 404 ? "Not Found" : status == 403 ? "Forbidden" : "OK",
        headers,
        new ByteArrayInputStream(message.getBytes(StandardCharsets.UTF_8)));
  }

  private static String guessMime(String path) {
    String lower = path.toLowerCase();
    if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
    if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
    if (lower.endsWith(".css")) return "text/css";
    if (lower.endsWith(".json") || lower.endsWith(".map")) return "application/json";
    if (lower.endsWith(".webmanifest")) return "application/manifest+json";
    if (lower.endsWith(".svg")) return "image/svg+xml";
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".ico")) return "image/x-icon";
    if (lower.endsWith(".txt")) return "text/plain";
    return "application/octet-stream";
  }

  @Override
  public void onBackPressed() {
    if (webView != null && webView.canGoBack()) {
      webView.goBack();
    } else {
      super.onBackPressed();
    }
  }

  @Override
  protected void onSaveInstanceState(Bundle outState) {
    super.onSaveInstanceState(outState);
    if (webView != null) webView.saveState(outState);
  }

  @Override
  protected void onDestroy() {
    if (webView != null) {
      webView.loadUrl("about:blank");
      webView.destroy();
      webView = null;
    }
    super.onDestroy();
  }
}
