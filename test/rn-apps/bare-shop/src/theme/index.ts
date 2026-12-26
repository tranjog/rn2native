import { Platform } from "react-native";

import { palette } from "./palette";

const unit = 4;

export const theme = {
  colors: { ...palette, border: "#dddddd" },
  spacing: { xs: unit, sm: unit * 2, md: unit * 4, lg: unit * 6 },
  fonts: {
    body: Platform.select({ ios: "Inter", android: "Inter-Regular" }),
    heading: { fontFamily: "Inter-Bold", fontSize: 24 },
  },
};
