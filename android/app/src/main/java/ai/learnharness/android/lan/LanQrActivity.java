package ai.learnharness.android.lan;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.media.Image;
import android.media.ImageReader;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Size;
import android.view.Gravity;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeWriter;

import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * QR code scanner (Camera2 + ZXing MultiFormatReader) and QR code display activity.
 * Requests CAMERA permission only when the user taps the scan button; provides a manual
 * pairing-code paste fallback and returns gracefully if permission is denied.
 */
public final class LanQrActivity extends Activity {
    public static final String EXTRA_MODE = "mode";
    public static final String MODE_SCAN = "scan";
    public static final String MODE_SHOW = "show";
    public static final String EXTRA_QR_PAYLOAD = "qr_payload";
    private static final int REQ_CAMERA = 3101;

    private TextureView previewView;
    private TextView statusView;
    private ImageView qrImageView;
    private EditText manualInput;

    private HandlerThread cameraThread;
    private Handler cameraHandler;
    private CameraDevice cameraDevice;
    private CameraCaptureSession captureSession;
    private ImageReader imageReader;
    private final MultiFormatReader qrReader = new MultiFormatReader();
    private final AtomicBoolean decoded = new AtomicBoolean(false);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String mode = getIntent().getStringExtra(EXTRA_MODE);
        if (MODE_SHOW.equals(mode)) {
            buildShowUi(getIntent().getStringExtra(EXTRA_QR_PAYLOAD));
        } else {
            buildScanUi();
        }
    }

    private void buildShowUi(String payload) {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER);
        root.setPadding(48, 48, 48, 48);
        root.setBackgroundColor(Color.parseColor("#111418"));

        TextView title = new TextView(this);
        title.setText("局域网配对二维码（120 秒有效）");
        title.setTextColor(Color.WHITE);
        title.setTextSize(18f);
        title.setGravity(Gravity.CENTER);
        root.addView(title);

        qrImageView = new ImageView(this);
        LinearLayout.LayoutParams imgParams = new LinearLayout.LayoutParams(680, 680);
        imgParams.topMargin = 32;
        imgParams.bottomMargin = 32;
        root.addView(qrImageView, imgParams);

        if (payload != null && !payload.isEmpty()) {
            try {
                Bitmap bmp = renderQrBitmap(payload, 680);
                qrImageView.setImageBitmap(bmp);
            } catch (Exception e) {
                title.setText("生成二维码失败: " + e.getMessage());
            }

            Button copyBtn = new Button(this);
            copyBtn.setText("复制配对码");
            copyBtn.setOnClickListener(v -> {
                android.content.ClipboardManager cm = (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(android.content.ClipData.newPlainText("LearnHarness LAN Pair", payload));
                    Toast.makeText(this, "配对码已复制", Toast.LENGTH_SHORT).show();
                }
            });
            root.addView(copyBtn);
        }

        Button closeBtn = new Button(this);
        closeBtn.setText("关闭");
        closeBtn.setOnClickListener(v -> finish());
        root.addView(closeBtn);
        setContentView(root);
        requestCameraAndStart();
    }

    private void buildScanUi() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(32, 48, 32, 32);
        root.setBackgroundColor(Color.parseColor("#111418"));

        statusView = new TextView(this);
        statusView.setText("点击“启动相机扫码”或手动粘贴配对码");
        statusView.setTextColor(Color.WHITE);
        statusView.setTextSize(15f);
        root.addView(statusView);

        previewView = new TextureView(this);
        LinearLayout.LayoutParams previewParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 640);
        previewParams.topMargin = 24;
        previewParams.bottomMargin = 24;
        previewView.setVisibility(View.GONE);
        root.addView(previewView, previewParams);

        Button scanBtn = new Button(this);
        scanBtn.setText("启动相机扫码");
        scanBtn.setOnClickListener(v -> requestCameraAndStart());
        root.addView(scanBtn);

        manualInput = new EditText(this);
        manualInput.setHint("或在此粘贴配对 JSON 载荷");
        manualInput.setTextColor(Color.WHITE);
        manualInput.setHintTextColor(Color.GRAY);
        root.addView(manualInput);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        Button submitBtn = new Button(this);
        submitBtn.setText("确认配对码");
        submitBtn.setOnClickListener(v -> {
            String text = manualInput.getText() != null ? manualInput.getText().toString().trim() : "";
            if (text.isEmpty()) {
                Toast.makeText(this, "请输入配对码", Toast.LENGTH_SHORT).show();
                return;
            }
            deliverResult(text);
        });
        Button cancelBtn = new Button(this);
        cancelBtn.setText("取消");
        cancelBtn.setOnClickListener(v -> {
            setResult(RESULT_CANCELED);
            finish();
        });
        row.addView(submitBtn);
        row.addView(cancelBtn);
        root.addView(row);

        setContentView(root);
        requestCameraAndStart();
    }

    private void requestCameraAndStart() {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            startCameraPreview();
        } else {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_CAMERA) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                startCameraPreview();
            } else {
                if (statusView != null) {
                    statusView.setText("相机权限被拒绝，可使用下方手动粘贴配对码");
                }
                Toast.makeText(this, "未授予相机权限，请手动粘贴配对码", Toast.LENGTH_SHORT).show();
            }
        }
    }

    private void startCameraPreview() {
        if (previewView == null) {
            return;
        }
        previewView.setVisibility(View.VISIBLE);
        if (statusView != null) {
            statusView.setText("正在打开相机，请对准二维码…");
        }
        startCameraThread();
        if (previewView.isAvailable()) {
            openCamera();
        } else {
            previewView.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
                @Override
                public void onSurfaceTextureAvailable(SurfaceTexture surface, int width, int height) {
                    openCamera();
                }

                @Override
                public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int width, int height) {
                }

                @Override
                public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) {
                    return true;
                }

                @Override
                public void onSurfaceTextureUpdated(SurfaceTexture surface) {
                }
            });
        }
    }

    private void openCamera() {
        CameraManager cm = (CameraManager) getSystemService(CAMERA_SERVICE);
        if (cm == null) {
            return;
        }
        try {
            String backCameraId = null;
            for (String id : cm.getCameraIdList()) {
                CameraCharacteristics chars = cm.getCameraCharacteristics(id);
                Integer facing = chars.get(CameraCharacteristics.LENS_FACING);
                if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) {
                    backCameraId = id;
                    break;
                }
            }
            if (backCameraId == null && cm.getCameraIdList().length > 0) {
                backCameraId = cm.getCameraIdList()[0];
            }
            if (backCameraId == null) {
                if (statusView != null) statusView.setText("未检测到可用相机");
                return;
            }
            if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                return;
            }
            cm.openCamera(backCameraId, new CameraDevice.StateCallback() {
                @Override
                public void onOpened(CameraDevice camera) {
                    cameraDevice = camera;
                    createCaptureSession();
                }

                @Override
                public void onDisconnected(CameraDevice camera) {
                    camera.close();
                    cameraDevice = null;
                }

                @Override
                public void onError(CameraDevice camera, int error) {
                    camera.close();
                    cameraDevice = null;
                }
            }, cameraHandler);
        } catch (CameraAccessException e) {
            if (statusView != null) {
                statusView.setText("无法打开相机: " + e.getMessage());
            }
        }
    }

    private void createCaptureSession() {
        if (cameraDevice == null || previewView == null || !previewView.isAvailable()) {
            return;
        }
        try {
            Size targetSize = new Size(1280, 720);
            SurfaceTexture texture = previewView.getSurfaceTexture();
            texture.setDefaultBufferSize(targetSize.getWidth(), targetSize.getHeight());
            Surface previewSurface = new Surface(texture);

            imageReader = ImageReader.newInstance(
                    targetSize.getWidth(), targetSize.getHeight(), ImageFormat.YUV_420_888, 2);
            imageReader.setOnImageAvailableListener(reader -> {
                try (Image image = reader.acquireLatestImage()) {
                    if (image == null || decoded.get()) {
                        return;
                    }
                    decodeYuvImage(image);
                } catch (Throwable ignored) {
                }
            }, cameraHandler);

            CaptureRequest.Builder builder = cameraDevice.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            builder.addTarget(previewSurface);
            builder.addTarget(imageReader.getSurface());
            builder.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);

            cameraDevice.createCaptureSession(
                    Arrays.asList(previewSurface, imageReader.getSurface()),
                    new CameraCaptureSession.StateCallback() {
                        @Override
                        public void onConfigured(CameraCaptureSession session) {
                            captureSession = session;
                            try {
                                session.setRepeatingRequest(builder.build(), null, cameraHandler);
                            } catch (CameraAccessException ignored) {
                            }
                        }

                        @Override
                        public void onConfigureFailed(CameraCaptureSession session) {
                        }
                    },
                    cameraHandler);
        } catch (CameraAccessException ignored) {
        }
    }

    private void decodeYuvImage(Image image) {
        Image.Plane yPlane = image.getPlanes()[0];
        ByteBuffer buffer = yPlane.getBuffer();
        byte[] data = new byte[buffer.remaining()];
        buffer.get(data);
        int width = image.getWidth();
        int height = image.getHeight();
        PlanarYUVLuminanceSource source = new PlanarYUVLuminanceSource(
                data, width, height, 0, 0, width, height, false);
        BinaryBitmap bitmap = new BinaryBitmap(new HybridBinarizer(source));
        try {
            Result result = qrReader.decode(bitmap);
            if (result != null && result.getText() != null && decoded.compareAndSet(false, true)) {
                runOnUiThread(() -> deliverResult(result.getText()));
            }
        } catch (Exception ignored) {
        } finally {
            qrReader.reset();
        }
    }

    private void deliverResult(String payload) {
        Intent data = new Intent();
        data.putExtra(EXTRA_QR_PAYLOAD, payload);
        setResult(RESULT_OK, data);
        finish();
    }

    private void startCameraThread() {
        if (cameraThread == null) {
            cameraThread = new HandlerThread("LanQrCamera");
            cameraThread.start();
            cameraHandler = new Handler(cameraThread.getLooper());
        }
    }

    private void stopCamera() {
        if (captureSession != null) {
            try {
                captureSession.close();
            } catch (Throwable ignored) {
            }
            captureSession = null;
        }
        if (cameraDevice != null) {
            try {
                cameraDevice.close();
            } catch (Throwable ignored) {
            }
            cameraDevice = null;
        }
        if (imageReader != null) {
            try {
                imageReader.close();
            } catch (Throwable ignored) {
            }
            imageReader = null;
        }
        if (cameraThread != null) {
            cameraThread.quitSafely();
            cameraThread = null;
            cameraHandler = null;
        }
    }

    @Override
    protected void onPause() {
        stopCamera();
        super.onPause();
    }

    public static Bitmap renderQrBitmap(String content, int sizePx) throws Exception {
        BitMatrix matrix = new QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, sizePx, sizePx);
        Bitmap bmp = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.RGB_565);
        for (int x = 0; x < sizePx; x++) {
            for (int y = 0; y < sizePx; y++) {
                bmp.setPixel(x, y, matrix.get(x, y) ? Color.BLACK : Color.WHITE);
            }
        }
        return bmp;
    }
}
