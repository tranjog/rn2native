package com.mobilitymanual.feature.__package__

import com.mobilitymanual.testing.FixedClock
import com.mobilitymanual.testing.MainDispatcherRule
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/** Behavior tests for `__feature__`, written against the ViewModel's `send` and `state` only. */
class __Name__ViewModelTest {
    @get:Rule val mainDispatcher = MainDispatcherRule()

    private val viewModel = __Name__ViewModel(__Name__Dependencies(clock = FixedClock()))

    @Test fun appearingIsRecorded() =
        runTest {
            viewModel.send(__Name__Action.OnAppear).join()
            assertTrue(viewModel.state.value.appeared)
        }
}
