import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { RotateCw } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

export function PullRequestPaneError({
  onRetry,
  onDismiss,
  message,
  testID = "pr-pane-error",
}: {
  onRetry: () => void;
  onDismiss?: () => void;
  message?: string;
  testID?: string;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.root} testID={testID}>
      <Text style={styles.message}>{message ?? t("workspace.git.diff.failedRefresh")}</Text>
      <View style={styles.actions}>
        <Button variant="ghost" size="xs" leftIcon={RotateCw} onPress={onRetry}>
          {t("common.actions.retry")}
        </Button>
        {onDismiss ? (
          <Button variant="ghost" size="xs" onPress={onDismiss}>
            {t("common.actions.dismiss")}
          </Button>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    backgroundColor: theme.colors.surfaceSidebar,
  },
  message: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  actions: {
    flexDirection: "row",
    gap: theme.spacing[2],
  },
}));
