package expo.modules.walkieservice

/** Whether a Talkie activity is in the foreground. Set by WalkieModule; a cold wake process means false.
 *  InputsReader also requires the screen to be on (spec §6.2 "Talkie open on screen"). */
object AppVisibility {
  @Volatile var foreground: Boolean = false
}
