package com.motorola.perf;

import android.os.Bundle;

// MotoPerfManagerWrapper casts the result of getSystemService("moto_perf") before
// checking for null. The service is absent, so the wrapper skips both hints.
public abstract class MotoPerfManager {
    public abstract void perfHintStart(int hint, int duration, Bundle extras);
    public abstract void perfHintEnd(int hint);
}
