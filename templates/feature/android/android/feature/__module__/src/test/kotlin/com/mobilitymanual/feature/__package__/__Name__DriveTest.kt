package com.mobilitymanual.feature.__package__

import com.mobilitymanual.testing.FixedClock
import com.mobilitymanual.testing.MainDispatcherRule
import com.mobilitymanual.testing.driveActions
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.Test

/** `rn2native feature drive __feature__ --platform android` runs this with RN2NATIVE_DRIVE_ACTIONS and RN2NATIVE_DRIVE_OUT set; otherwise it does nothing. */
class __Name__DriveTest {
    @get:Rule val mainDispatcher = MainDispatcherRule()

    @Test fun drive() =
        runTest {
            val viewModel = __Name__ViewModel(__Name__Dependencies(clock = FixedClock()))
            driveActions<__Name__Action, __Name__State>(
                send = { viewModel.send(it).join() },
                current = { viewModel.state.value },
            )
        }
}
