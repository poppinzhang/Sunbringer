import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput, type AppTextInputProps } from "../../components/ui/AppText";

function PairingRowLabel({ label }: { readonly label: string }) {
  return (
    <Text
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="w-20 text-base leading-[23px] text-foreground-muted"
    >
      {label}
    </Text>
  );
}

export function PairingInputRow({
  label,
  ...inputProps
}: Omit<AppTextInputProps, "accessibilityLabel" | "className"> & {
  readonly label: string;
}) {
  return (
    <View collapsable={false} className="min-h-[48px] flex-row items-center gap-3 px-4">
      <PairingRowLabel label={label} />
      <AppTextInput
        {...inputProps}
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        lineBreakModeIOS="middle"
        textAlignVertical="center"
        className="min-h-[48px] flex-1 self-stretch rounded-none border-0 bg-transparent p-0 text-base leading-[23px]"
      />
    </View>
  );
}

/** A value the form chose rather than one typed, with the way back to typing it. */
export function PairingChoiceRow(props: {
  readonly label: string;
  readonly value: string;
  readonly clearLabel: string;
  readonly disabled?: boolean;
  readonly onClear: () => void;
}) {
  return (
    <View collapsable={false} className="min-h-[48px] flex-row items-center gap-3 px-4">
      <PairingRowLabel label={props.label} />
      <Text
        accessibilityLabel={`${props.label}, ${props.value}`}
        className="min-w-0 flex-1 text-base leading-[23px] text-foreground"
        numberOfLines={1}
        ellipsizeMode="middle"
      >
        {props.value}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.clearLabel}
        accessibilityState={{ disabled: Boolean(props.disabled) }}
        disabled={props.disabled}
        hitSlop={12}
        onPress={props.onClear}
        className="min-h-6 min-w-6 items-center justify-center active:opacity-60"
      >
        <SymbolView name="xmark.circle.fill" size={18} tintColorClassName="accent-icon-muted" />
      </Pressable>
    </View>
  );
}
