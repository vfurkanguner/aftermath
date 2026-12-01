package io.aftermath.e2e.typing;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.view.Choreographer;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;

/**
 * Phase 12, Task 5: the device perf tests' Android latency and frame-rate target.
 *
 * One full-screen view (no status bar; the navigation bar stays, outside the measured point):
 * - every touch-down flips the whole screen between pure red and pure blue (the first changed
 *   frame after a tap is the input-to-photon end point);
 * - started with {@code --ez animate true}, the colour also cycles through hues on every display
 *   frame (Choreographer), so the emulator's screen changes on every frame (the fps test).
 */
public class FlipActivity extends Activity {
    private static final int[] COLOURS = {Color.rgb(255, 0, 0), Color.rgb(0, 0, 255)};
    /** Degrees of hue advanced per frame in animate mode (a full turn in about two seconds at 60 Hz). */
    private static final float HUE_STEP = 3f;
    private View screen;
    private int flips;
    private float hue;
    private boolean animate;

    private final Choreographer.FrameCallback tick = new Choreographer.FrameCallback() {
        @Override
        public void doFrame(long frameTimeNanos) {
            if (!animate) return;
            hue = (hue + HUE_STEP) % 360f;
            screen.setBackgroundColor(Color.HSVToColor(new float[] {hue, 1f, 1f}));
            Choreographer.getInstance().postFrameCallback(this);
        }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        animate = getIntent().getBooleanExtra("animate", false);
        screen = new View(this);
        screen.setContentDescription("aftermath_flip");
        screen.setBackgroundColor(COLOURS[0]);
        screen.setOnTouchListener(new View.OnTouchListener() {
            @Override
            public boolean onTouch(View v, MotionEvent event) {
                if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
                    flips += 1;
                    v.setBackgroundColor(COLOURS[flips % COLOURS.length]);
                }
                return true;
            }
        });
        // No immersive flags: Android's "Viewing full screen" hint would cover the top and take the
        // first tap (measured, perf rerun 2026-12-01). The theme hides the status bar only.
        setContentView(screen);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (animate) Choreographer.getInstance().postFrameCallback(tick);
    }

    @Override
    protected void onPause() {
        super.onPause();
        Choreographer.getInstance().removeFrameCallback(tick);
    }
}
