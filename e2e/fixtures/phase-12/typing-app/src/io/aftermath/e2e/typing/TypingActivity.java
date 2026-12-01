package io.aftermath.e2e.typing;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.Spanned;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Phase 12, Task 4: a fixed, idle screen for the device-tool typing tests and the Device tab's
 * mapping test (Settings' search view moved and closed on its own: fix round 3).
 *
 * Everything the tests read is in the UI tree (uiautomator): the views carry content
 * descriptions, and the mirror line shows the fields' values and the target's clicks:
 * {@code field=<value>|field2=<value>|clicks=<n>}.
 *
 * Modes ({@code --es mode <mode>}):
 * - {@code plain} (default): one field, focused;
 * - {@code drop:N}: the field drops the first N characters typed into it (an app still settling);
 * - {@code advance}: the field holds 4 characters, then focus moves to a second, empty field;
 * - {@code clear}: the field empties itself after every change;
 * - {@code target}: no field, only the click target: a small square off the centre (a fifth of the
 *   short side, an eighth of it in from the left), which a click mapped through the wrong turn misses.
 *
 * The same APK carries {@link FlipActivity}, the device perf tests' latency target (Task 5).
 */
public class TypingActivity extends Activity {
    private static final int ADVANCE_LENGTH = 4;
    private static final float TEXT_SP = 22f;
    private EditText field;
    private EditText field2;
    private TextView mirror;
    private int clicks;
    private int dropped;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        String mode = getIntent().getStringExtra("mode");
        if (mode == null) mode = "plain";

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.WHITE);
        root.setPadding(32, 96, 32, 32);

        mirror = new TextView(this);
        mirror.setContentDescription("aftermath_mirror");
        mirror.setTextSize(TEXT_SP);
        mirror.setTextColor(Color.BLACK);
        root.addView(mirror, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        if (!mode.equals("target")) {
            field = newField("aftermath_field");
            root.addView(field);
            if (mode.startsWith("drop:")) {
                final int drop = Integer.parseInt(mode.substring("drop:".length()));
                field.setFilters(new InputFilter[] {new InputFilter() {
                    @Override
                    public CharSequence filter(CharSequence source, int start, int end, Spanned dest, int dstart, int dend) {
                        if (dropped >= drop || end <= start) return null;
                        int take = Math.min(drop - dropped, end - start);
                        dropped += take;
                        return source.subSequence(start + take, end);
                    }
                }});
            }
            if (mode.equals("advance")) {
                field.setFilters(new InputFilter[] {new InputFilter.LengthFilter(ADVANCE_LENGTH)});
                field2 = newField("aftermath_field2");
                root.addView(field2);
                field.addTextChangedListener(new Watcher() {
                    @Override
                    public void afterTextChanged(Editable s) {
                        update();
                        if (s.length() >= ADVANCE_LENGTH) field2.requestFocus();
                    }
                });
            } else if (mode.equals("clear")) {
                field.addTextChangedListener(new Watcher() {
                    @Override
                    public void afterTextChanged(final Editable s) {
                        if (s.length() > 0) field.post(new Runnable() {
                            @Override
                            public void run() {
                                field.setText("");
                            }
                        });
                        update();
                    }
                });
            }
        }

        Button target = new Button(this);
        target.setText("TARGET");
        target.setContentDescription("aftermath_target");
        target.setAllCaps(false);
        target.setGravity(Gravity.CENTER);
        target.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                clicks += 1;
                update();
            }
        });
        if (mode.equals("target")) {
            // A small square off the centre (a fifth of the short side, an eighth in from the
            // left): a click mapped through the wrong turn misses it in every orientation.
            int w = getResources().getDisplayMetrics().widthPixels;
            int h = getResources().getDisplayMetrics().heightPixels;
            int side = Math.min(w, h) / 5;
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(side, side);
            lp.leftMargin = Math.min(w, h) / 8;
            lp.topMargin = side;
            root.addView(target, lp);
        } else {
            root.addView(target, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        }

        setContentView(root);
        update();
        if (field != null) field.requestFocus();
    }

    private EditText newField(String name) {
        EditText f = new EditText(this);
        f.setContentDescription(name);
        f.setSingleLine(true);
        f.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        f.setTextSize(TEXT_SP);
        f.addTextChangedListener(new Watcher() {
            @Override
            public void afterTextChanged(Editable s) {
                update();
            }
        });
        return f;
    }

    private void update() {
        if (mirror == null) return;
        String a = field == null ? "" : field.getText().toString();
        String b = field2 == null ? "" : field2.getText().toString();
        mirror.setText("field=" + a + "|field2=" + b + "|clicks=" + clicks);
    }

    private abstract static class Watcher implements TextWatcher {
        @Override
        public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

        @Override
        public void onTextChanged(CharSequence s, int start, int before, int count) {}
    }
}
