module signed_compare(input wire signed [3:0] sample, output wire negative);
    assign negative = sample < 0;
endmodule
