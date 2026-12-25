package com.ownnotes.app;

import android.os.Bundle;
import android.view.WindowManager;
import com.getcapacitor.BridgeActivity;
import com.capacitorjs.plugins.clipboard.ClipboardPlugin;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ClipboardPlugin.class);
        super.onCreate(savedInstanceState);
        // Keeps notes and the recovery phrase out of screenshots, recordings and the recents thumbnail
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    }
}

